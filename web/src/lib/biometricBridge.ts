/**
 * Hardware Biometric Bridge for Shop Counter Scanners & Platform Biometrics.
 * Supports:
 *  - UIDAI / Mantra MFS100 / Startek / Morpho local RD Service (http://127.0.0.1:11100..11105)
 *  - SecuGen WebAPI (http://127.0.0.1:8004/SGIFPCapture or custom HTTPS port)
 *  - Custom shop scanner HTTP endpoint (eSSL / ZKTeco local agent)
 *  - Browser / Windows Hello WebAuthn Platform Authenticator (PublicKeyCredential)
 */

export type BiometricDriver =
  | 'RD_SERVICE'
  | 'SECU_GEN'
  | 'ESSL_AGENT'
  | 'WEBAUTHN_WINDOWS';

export interface HardwareProbeResult {
  connected: boolean;
  driver: BiometricDriver | 'NONE';
  deviceLabel: string;
  endpointUrl?: string;
  detail: string;
}

export interface BiometricCaptureResult {
  ok: boolean;
  method: 'Fingerprint';
  driverUsed: BiometricDriver | 'MANUAL';
  templateHash?: string;
  credentialId?: string;
  qualityScore?: number;
  error?: string;
}

function arrayBufferToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUint8Array(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const raw = atob(b64 + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function sha256ShortHex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .slice(0, 12)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 1500): Promise<Response> {
  const ctrl = new AbortController();
  const id = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    window.clearTimeout(id);
  }
}

export async function isPlatformBiometricAvailable(): Promise<boolean> {
  try {
    if (
      typeof window !== 'undefined' &&
      window.PublicKeyCredential &&
      typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
    ) {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch {}
  return false;
}

/**
 * Probes local shop scanner services (Mantra RD Service ports 11100-11102, SecuGen WebAPI,
 * custom configured endpoint, or built-in Windows Hello/WebAuthn sensor).
 */
export async function probeBiometricHardware(customEndpointUrl?: string): Promise<HardwareProbeResult> {
  if (customEndpointUrl && customEndpointUrl.trim()) {
    try {
      const res = await fetchWithTimeout(customEndpointUrl.trim(), { method: 'RDSERVICE' }, 1400);
      if (res.ok || res.status < 500) {
        return {
          connected: true,
          driver: 'RD_SERVICE',
          deviceLabel: 'Configured Shop Scanner',
          endpointUrl: customEndpointUrl.trim(),
          detail: `Connected to scanner agent at ${customEndpointUrl.trim()}`
        };
      }
    } catch {
      // Fall through to standard port probe
    }
  }

  for (const port of [11100, 11101, 11102]) {
    const url = `http://127.0.0.1:${port}`;
    try {
      const res = await fetchWithTimeout(url, { method: 'RDSERVICE' }, 900);
      const body = await res.text();
      if (body && (body.includes('RDService') || body.includes('READY') || res.ok)) {
        const isReady = body.toUpperCase().includes('READY');
        return {
          connected: isReady,
          driver: 'RD_SERVICE',
          deviceLabel: `USB RD Service Scanner (Port ${port})`,
          endpointUrl: url,
          detail: isReady
            ? `RD Service hardware READY on port ${port}`
            : `RD Service detected on port ${port} (attach USB fingerprint reader)`
        };
      }
    } catch {
      // Port not listening
    }
  }

  // Probe SecuGen WebAPI default HTTP port
  try {
    const res = await fetchWithTimeout('http://127.0.0.1:8004/SGIFPCapture', { method: 'OPTIONS' }, 800);
    if (res.ok || res.status < 500) {
      return {
        connected: true,
        driver: 'SECU_GEN',
        deviceLabel: 'SecuGen USB Scanner',
        endpointUrl: 'http://127.0.0.1:8004/SGIFPCapture',
        detail: 'SecuGen WebAPI service detected on port 8004'
      };
    }
  } catch {}

  const webAuthnOk = await isPlatformBiometricAvailable();
  if (webAuthnOk) {
    return {
      connected: true,
      driver: 'WEBAUTHN_WINDOWS',
      deviceLabel: 'Windows Hello / Built-In Biometric Sensor',
      detail: 'Platform fingerprint / biometric sensor ready via WebAuthn'
    };
  }

  return {
    connected: false,
    driver: 'NONE',
    deviceLabel: 'No Local USB Scanner Detected',
    detail: 'Connect Mantra/Startek RD Service (127.0.0.1:11100) or SecuGen WebAPI, or use RFID / Employee PIN'
  };
}

/**
 * Triggers a live fingerprint capture against connected RD Service / SecuGen / Windows Hello hardware.
 */
export async function captureLiveFingerprint(
  probe: HardwareProbeResult,
  expectedCredentialId?: string
): Promise<BiometricCaptureResult> {
  if (probe.driver === 'RD_SERVICE' && probe.endpointUrl) {
    try {
      const pidOptions =
        '<PidOptions ver="1.0"><Opts fCount="1" fType="2" iCount="0" pCount="0" format="0" pidVer="2.0" timeout="12000" env="P" /></PidOptions>';
      const res = await fetchWithTimeout(
        `${probe.endpointUrl}/rd/capture`,
        {
          method: 'CAPTURE',
          headers: { 'Content-Type': 'text/xml; charset=utf-8' },
          body: pidOptions
        },
        13000
      );
      const xml = await res.text();
      const errMatch = xml.match(/errCode="(\d+)"/i);
      const errCode = errMatch ? Number(errMatch[1]) : 0;
      if (errCode !== 0) {
        const infoMatch = xml.match(/errInfo="([^"]*)"/i);
        return {
          ok: false,
          method: 'Fingerprint',
          driverUsed: 'RD_SERVICE',
          error: infoMatch?.[1] || `Scanner error code ${errCode}`
        };
      }
      const qMatch = xml.match(/qScore="(\d+)"/i);
      const dataMatch = xml.match(/<Data[^>]*>([^<]+)<\/Data>/i);
      const rawData = dataMatch?.[1] || xml;
      const hash = await sha256ShortHex(rawData);
      return {
        ok: true,
        method: 'Fingerprint',
        driverUsed: 'RD_SERVICE',
        templateHash: hash,
        qualityScore: qMatch ? Number(qMatch[1]) : 75
      };
    } catch (err) {
      return {
        ok: false,
        method: 'Fingerprint',
        driverUsed: 'RD_SERVICE',
        error: err instanceof Error ? err.message : 'Failed to communicate with RD Service scanner'
      };
    }
  }

  if (probe.driver === 'SECU_GEN' && probe.endpointUrl) {
    try {
      const res = await fetchWithTimeout(
        probe.endpointUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'Timeout=10000&Quality=50&templateFormat=ISO'
        },
        11000
      );
      const json = await res.json();
      if (json && Number(json.ErrorCode) === 0 && json.TemplateBase64) {
        const hash = await sha256ShortHex(String(json.TemplateBase64));
        return {
          ok: true,
          method: 'Fingerprint',
          driverUsed: 'SECU_GEN',
          templateHash: hash,
          qualityScore: Number(json.ImageQuality || 75)
        };
      }
      return {
        ok: false,
        method: 'Fingerprint',
        driverUsed: 'SECU_GEN',
        error: `SecuGen capture error (${json?.ErrorCode ?? 'unknown'})`
      };
    } catch (err) {
      return {
        ok: false,
        method: 'Fingerprint',
        driverUsed: 'SECU_GEN',
        error: err instanceof Error ? err.message : 'SecuGen WebAPI call failed'
      };
    }
  }

  if (probe.driver === 'WEBAUTHN_WINDOWS') {
    try {
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const assertion = (await navigator.credentials.get({
        publicKey: {
          challenge,
          timeout: 30000,
          userVerification: 'required',
          ...(expectedCredentialId
            ? {
                allowCredentials: [
                  {
                    type: 'public-key',
                    id: base64UrlToUint8Array(expectedCredentialId) as BufferSource
                  }
                ]
              }
            : {})
        }
      })) as PublicKeyCredential | null;

      if (!assertion) {
        return { ok: false, method: 'Fingerprint', driverUsed: 'WEBAUTHN_WINDOWS', error: 'Biometric prompt cancelled.' };
      }
      return {
        ok: true,
        method: 'Fingerprint',
        driverUsed: 'WEBAUTHN_WINDOWS',
        credentialId: assertion.id
      };
    } catch (err) {
      return {
        ok: false,
        method: 'Fingerprint',
        driverUsed: 'WEBAUTHN_WINDOWS',
        error: err instanceof Error ? err.message : 'Windows Hello biometric verification cancelled or failed.'
      };
    }
  }

  return {
    ok: false,
    method: 'Fingerprint',
    driverUsed: 'MANUAL',
    error: 'No live fingerprint scanner detected. Connect shop scanner or verify with RFID / Employee PIN.'
  };
}

/**
 * Registers a staff member's fingerprint via connected RD Service / SecuGen / Windows Hello hardware.
 */
export async function enrollStaffBiometric(
  probe: HardwareProbeResult,
  staff: { id: string; empCode: string; name: string }
): Promise<BiometricCaptureResult> {
  if (probe.driver === 'WEBAUTHN_WINDOWS') {
    try {
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const userId = new TextEncoder().encode(staff.id);
      const cred = (await navigator.credentials.create({
        publicKey: {
          challenge,
          rp: { name: 'Barakah Bepaar POS' },
          user: {
            id: userId,
            name: `${staff.empCode} - ${staff.name}`,
            displayName: staff.name
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 }
          ],
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            userVerification: 'required'
          },
          timeout: 30000
        }
      })) as PublicKeyCredential | null;

      if (!cred) {
        return { ok: false, method: 'Fingerprint', driverUsed: 'WEBAUTHN_WINDOWS', error: 'Enrollment cancelled.' };
      }
      const credId = arrayBufferToBase64Url(cred.rawId);
      return {
        ok: true,
        method: 'Fingerprint',
        driverUsed: 'WEBAUTHN_WINDOWS',
        credentialId: credId
      };
    } catch (err) {
      return {
        ok: false,
        method: 'Fingerprint',
        driverUsed: 'WEBAUTHN_WINDOWS',
        error: err instanceof Error ? err.message : 'Platform fingerprint enrollment failed.'
      };
    }
  }

  return captureLiveFingerprint(probe);
}
