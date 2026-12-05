package com.example.panelscan.feature.measurement.ar.quality

import android.media.Image
import com.example.panelscan.feature.measurement.ar.WorldPoint3
import com.google.ar.core.Coordinates2d
import com.google.ar.core.Frame
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min

/** Short-lived images and metric points are consumed on the AR frame thread. */
class DepthPatchSampler {
    data class Patch(
        val fit: PlaneFitResult?, val centreDistance: Float?, val source: SurfaceEvidenceSource,
        val timestamp: Long, val confidentFraction: Float, val inlierFraction: Float, val coverage: Int
    )
    private var lastTimestamp = 0L

    fun reset() { lastTimestamp = 0L }

    fun sample(frame: Frame, width: Int, height: Int): Patch? {
        // Reprojected raw depth is useful for display, but never adds an independent vote.
        var rawPatch: Patch? = null
        var rawTimestamp: Long? = null
        val raw = runCatching { frame.acquireRawDepthImage16Bits() }.getOrNull()
        if (raw != null) {
            raw.use { depth ->
                if (depth.timestamp <= lastTimestamp) return null
                val confidence = runCatching { frame.acquireRawDepthConfidenceImage() }.getOrNull()
                confidence?.use { rawPatch = read(frame, depth, it, width, height, SurfaceEvidenceSource.RAW_DEPTH_FIT) }
                rawTimestamp = depth.timestamp
                lastTimestamp = depth.timestamp
                if (rawPatch?.fit != null) return rawPatch
            }
        }
        // Explicitly weaker fallback. If raw data exists, it owns freshness for both paths.
        val full = runCatching { frame.acquireDepthImage16Bits() }.getOrNull() ?: return rawPatch
        full.use { depth ->
            val id = rawTimestamp ?: depth.timestamp
            if (raw == null && id <= lastTimestamp) return null
            lastTimestamp = id
            return read(frame, depth, null, width, height, SurfaceEvidenceSource.DEPTH_FIT).copy(timestamp = id)
        }
    }

    private fun read(frame: Frame, depth: Image, confidence: Image?, width: Int, height: Int, source: SurfaceEvidenceSource): Patch {
        val count = 81
        val input = FloatArray(count * 2)
        // Use a slightly wider patch for Full Depth fallback on smooth painted walls so ARCore's
        // dense depth map spans enough surface area to lock cleanly without corner interference.
        val patchFraction = if (confidence != null) 0.12f else 0.15f
        val radius = patchFraction * min(width, height)
        for (i in 0 until count) {
            input[2 * i] = width / 2f + (i % 9 - 4) * radius / 4f
            input[2 * i + 1] = height / 2f + (i / 9 - 4) * radius / 4f
        }
        val uv = FloatArray(input.size)
        frame.transformCoordinates2d(Coordinates2d.VIEW, input, Coordinates2d.TEXTURE_NORMALIZED, uv)
        val intrinsics = frame.camera.textureIntrinsics
        val dims = intrinsics.imageDimensions
        val focal = intrinsics.focalLength
        val principal = intrinsics.principalPoint
        val sx = depth.width.toFloat() / dims[0]
        val sy = depth.height.toFloat() / dims[1]
        val p = depth.planes[0]
        val bytes = p.buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val cp = confidence?.planes?.get(0)
        val cb = cp?.buffer?.duplicate()
        val cameraPose = frame.camera.pose
        val cameraPosition = WorldPoint3(cameraPose.tx(), cameraPose.ty(), cameraPose.tz())
        val samples = ArrayList<RobustDepthGeometry.Sample>(count)
        val visited = HashSet<Int>()
        var centreDistance: Float? = null
        for (i in 0 until count) {
            if (!uv[2*i].isFinite() || !uv[2*i+1].isFinite() || uv[2*i] !in 0f..1f || uv[2*i+1] !in 0f..1f) continue
            val x = (uv[2*i] * depth.width).toInt().coerceIn(0, depth.width - 1)
            val y = (uv[2*i+1] * depth.height).toInt().coerceIn(0, depth.height - 1)
            if (!visited.add(y * depth.width + x)) continue
            val offset = y * p.rowStride + x * p.pixelStride
            if (offset + 1 >= bytes.limit()) continue
            val mm = bytes.getShort(offset).toInt() and 0xFFFF
            if (mm !in 350..12000) continue
            if (cp != null && cb != null) {
                val confidenceOffset = y * cp.rowStride + x * cp.pixelStride
                // Allow moderate-confidence depth samples (90..255) so smooth painted walls,
                // reflections, and shadow spots acquire a plane faster while RANSAC still rejects outliers.
                if (confidenceOffset >= cb.limit() || (cb.get(confidenceOffset).toInt() and 0xFF) < 90) continue
            }
            val cameraPoint = RobustDepthGeometry.cameraPoint(x + 0.5f, y + 0.5f, mm / 1000f,
                focal[0] * sx, focal[1] * sy, principal[0] * sx, principal[1] * sy) ?: continue
            val world = cameraPose.transformPoint(floatArrayOf(cameraPoint.x, cameraPoint.y, cameraPoint.z))
            val point = WorldPoint3(world[0], world[1], world[2])
            samples += RobustDepthGeometry.Sample(point, (i % 9 - 4).toFloat(), (i / 9 - 4).toFloat())
            if (i == count / 2) centreDistance = point.minus(cameraPosition).length()
        }
        val range = centreDistance ?: samples.takeIf { it.isNotEmpty() }?.let {
            it.map { s -> s.point.minus(cameraPosition).length() }.sorted()[it.size / 2]
        } ?: 1.5f
        val tolerance = if (confidence != null) {
            max(0.014f, 0.009f * range)
        } else {
            max(0.019f, 0.013f * range)
        }
        val minimum = if (confidence != null) 12 else 18
        val fullResult = RobustDepthGeometry.fit(samples, tolerance, minimum)
        // When the center reticle is aimed near a wall-floor junction (baseboard), a vertical
        // room corner, or a recessed ceiling cove/soffit lip, the full 9x9 patch straddles two
        // perpendicular planes and either fails RANSAC or gets dominated by the adjacent surface.
        // Fall back to the cleanest sub-patch passing through the center reticle.
        val result = if (fullResult != null && kotlin.math.abs(fullResult.fit.normal.y) <= 0.70f) {
            fullResult
        } else {
            val subMinimum = max(10, (minimum * 2) / 3)
            val subCandidates = listOf(
                samples.filter { it.v <= 1f }.map { RobustDepthGeometry.Sample(it.point, it.u, it.v + 1.5f) },
                samples.filter { it.v >= -1f }.map { RobustDepthGeometry.Sample(it.point, it.u, it.v - 1.5f) },
                samples.filter { it.u <= 1f }.map { RobustDepthGeometry.Sample(it.point, it.u + 1.5f, it.v) },
                samples.filter { it.u >= -1f }.map { RobustDepthGeometry.Sample(it.point, it.u - 1.5f, it.v) }
            )
            // If fullResult already fit a horizontal surface, only override it when a sub-patch
            // finds a vertical wall at the center reticle (baseboard case). When fullResult failed
            // completely (straddling a corner or ceiling cove), accept either a clean vertical wall
            // or a clean horizontal ceiling/surface at the center reticle.
            val allowHorizontalSub = fullResult == null
            val bestSub = subCandidates.mapNotNull { subSamples ->
                val candidate = RobustDepthGeometry.fit(subSamples, tolerance, subMinimum) ?: return@mapNotNull null
                val centerOnPlane = samples.any { s ->
                    kotlin.math.abs(s.u) <= 1f && kotlin.math.abs(s.v) <= 1f &&
                        kotlin.math.abs(s.point.minus(candidate.fit.centroid).dot(candidate.fit.normal)) <= tolerance
                }
                val ny = kotlin.math.abs(candidate.fit.normal.y)
                val orientationOk = ny < 0.35f || (allowHorizontalSub && ny > 0.78f)
                if (centerOnPlane && orientationOk) candidate else null
            }.minByOrNull { it.fit.rmsResidual }
            bestSub ?: fullResult
        }
        return Patch(result?.fit, centreDistance, source, depth.timestamp,
            (if (confidence != null) samples.size.toFloat() / count else 0f), result?.fraction ?: 0f, result?.coverage ?: 0)
    }
}
