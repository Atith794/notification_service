/** Framework-neutral HTTP helper. Obtain the real FCM token using the Android Firebase SDK.
 * Supply your existing app JWT, not a Firebase service-account credential.
 * Persist installationId (UUID) and bindingSecret (32 random bytes, base64url) in device-local secure storage.
 * Do not call on iOS. The backend accepts platform: android only.
 */
export interface AndroidDevice {
  installationId: string;
  bindingSecret: string;
  registrationToken: string;
}

export async function registerAndroidDevice(baseUrl: string, accessToken: string, device: AndroidDevice) {
  const response = await fetch(`${baseUrl}/api/fcm/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      platform: 'android', installation_id: device.installationId,
      registration_token: device.registrationToken, binding_secret: device.bindingSecret,
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? 'Android device registration failed');
  return result.data;
}

export async function unregisterAndroidDevice(baseUrl: string, accessToken: string, installationId: string, bindingSecret: string) {
  const response = await fetch(`${baseUrl}/api/fcm/devices/${encodeURIComponent(installationId)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ binding_secret: bindingSecret }),
  });
  if (!response.ok) throw new Error('Android device removal failed');
}
