package com.example.panelscan.core.auth

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.example.panelscan.core.config.IntegrationConfig
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

sealed interface GoogleSignInResult {
    /** A Google ID token for the backend to verify (POST /auth/google). */
    data class Token(val idToken: String) : GoogleSignInResult
    /** The customer closed the Google sheet; nothing to show. */
    data object Cancelled : GoogleSignInResult
    data class Error(val message: String) : GoogleSignInResult
}

/** Result delivered back to the app via `panelscan://auth/google?ticket=...` or `?error=...`. */
data class GoogleOAuthCallback(
    val ticket: String? = null,
    val error: String? = null
)

/**
 * "Continue with Google" for the Android app.
 *
 * Uses the backend's Google OAuth 2.0 browser flow (`GET /api/auth/google?platform=mobile`)
 * returning via the `panelscan://auth/google?ticket=...` deep link, so sign-in works
 * reliably across every Android build and device without depending on APK keystore SHA-1
 * registration in Google Cloud Console.
 */
object GoogleSignIn {

    private val _pendingCallback = MutableStateFlow<GoogleOAuthCallback?>(null)
    val pendingCallback: StateFlow<GoogleOAuthCallback?> = _pendingCallback.asStateFlow()

    /** Opens Google's OAuth sign-in page in the device browser via the PanelScan backend. */
    fun launchBrowserSignIn(context: Context, acceptedTerms: Boolean = false): Boolean {
        val baseUrl = IntegrationConfig.apiBaseUrl.trimEnd('/')
        if (baseUrl.isBlank()) return false

        val uri = Uri.parse("$baseUrl/auth/google").buildUpon()
            .appendQueryParameter("platform", "mobile")
            .apply {
                if (acceptedTerms) appendQueryParameter("acceptedTerms", "true")
            }
            .build()

        val intent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching {
            context.startActivity(intent)
            true
        }.getOrDefault(false)
    }

    /** Captures a `panelscan://auth/google` deep link received by MainActivity. */
    fun onDeepLinkIntent(intent: Intent?): Boolean {
        val data = intent?.data ?: return false
        if (data.scheme != "panelscan" || data.host != "auth") return false
        val path = data.path.orEmpty()
        if (!path.startsWith("/google")) return false

        val ticket = data.getQueryParameter("ticket")?.takeIf { it.isNotBlank() }
        val error = data.getQueryParameter("error")?.takeIf { it.isNotBlank() }
        if (ticket == null && error == null) return false

        _pendingCallback.value = GoogleOAuthCallback(ticket = ticket, error = error)
        return true
    }

    fun consumeCallback() {
        _pendingCallback.value = null
    }

    suspend fun requestIdToken(activityContext: Context): GoogleSignInResult {
        val clientId = IntegrationConfig.googleWebClientId
        if (clientId.isBlank()) return GoogleSignInResult.Error("Google sign-in is not set up in this build.")

        val request = GetCredentialRequest.Builder()
            .addCredentialOption(GetSignInWithGoogleOption.Builder(clientId).build())
            .build()

        return try {
            val credential = CredentialManager.create(activityContext).getCredential(activityContext, request).credential
            if (credential is CustomCredential && credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                GoogleSignInResult.Token(GoogleIdTokenCredential.createFrom(credential.data).idToken)
            } else {
                GoogleSignInResult.Error("Google didn't return an account. Please try again.")
            }
        } catch (error: GetCredentialCancellationException) {
            GoogleSignInResult.Cancelled
        } catch (error: NoCredentialException) {
            GoogleSignInResult.Error("No Google account is available. Add a Google account to this phone in Settings, then try again.")
        } catch (error: GetCredentialException) {
            GoogleSignInResult.Error("Google sign-in didn't work: ${error.message ?: error.type}")
        }
    }
}
