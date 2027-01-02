import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  Download,
  HardDrive,
  Laptop,
  ShieldAlert,
  ShieldCheck,
  Store
} from 'lucide-react';
import { APP_VERSION, APP_VERSION_TAG } from '../lib/version';
import barakahIcon from '../assets/barakah-icon.png';
import './DesktopDownloadPage.css';

export interface DesktopReleaseMetadata {
  schemaVersion?: string;
  appName?: string;
  version: string;
  architecture: string;
  installerFilename: string;
  downloadPath: string;
  portableFilename?: string;
  portableDownloadPath?: string;
  sizeBytes: number | null;
  sha256: string | null;
  portableSizeBytes?: number | null;
  portableSha256?: string | null;
  signed: boolean;
  authenticodeStatus?: string;
  defaultBackendUrl?: string;
  minWindows?: string;
  commitSha?: string | null;
  generatedAt?: string | null;
  publishNote?: string;
}

type ProbeState = 'checking' | 'ready' | 'pending' | 'html_fallback';

const FALLBACK_METADATA: DesktopReleaseMetadata = {
  appName: 'Barakah Bepaar',
  version: APP_VERSION,
  architecture: 'Windows x64 (64-bit)',
  installerFilename: `Barakah-Bepaar-Setup-${APP_VERSION}-x64.exe`,
  downloadPath: `/downloads/Barakah-Bepaar-Setup-${APP_VERSION}-x64.exe`,
  portableFilename: `Barakah-Bepaar-${APP_VERSION}-Portable-x64.exe`,
  portableDownloadPath: `/downloads/Barakah-Bepaar-${APP_VERSION}-Portable-x64.exe`,
  sizeBytes: null,
  sha256: null,
  portableSizeBytes: null,
  portableSha256: null,
  signed: false,
  authenticodeStatus: 'NotSigned',
  defaultBackendUrl: 'https://bepaar.barakahtechnologies.com',
  minWindows: 'Windows 10 / Windows 11 (64-bit)'
};

function formatByteSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return 'Awaiting uploaded installer';
  }
  const mb = (bytes / (1024 * 1024)).toFixed(2);
  return `${mb} MB (${bytes.toLocaleString('en-IN')} bytes)`;
}

async function probeInstallerBinary(pathUrl: string): Promise<{
  state: ProbeState;
  contentLength: number | null;
}> {
  try {
    const res = await fetch(pathUrl, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) {
      return { state: 'pending', contentLength: null };
    }
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      return { state: 'html_fallback', contentLength: null };
    }
    const rawLen = Number(res.headers.get('content-length'));
    const contentLength = Number.isFinite(rawLen) && rawLen > 0 ? rawLen : null;
    return { state: 'ready', contentLength };
  } catch {
    return { state: 'pending', contentLength: null };
  }
}

interface DesktopDownloadPageProps {
  onBack: () => void;
}

export const DesktopDownloadPage: React.FC<DesktopDownloadPageProps> = ({ onBack }) => {
  const [meta, setMeta] = useState<DesktopReleaseMetadata>(FALLBACK_METADATA);
  const [probeState, setProbeState] = useState<ProbeState>('checking');
  const [probedBytes, setProbedBytes] = useState<number | null>(null);
  const [portableReady, setPortableReady] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let resolvedMeta = FALLBACK_METADATA;
      try {
        const res = await fetch('/downloads/desktop-release.json', { cache: 'no-store' });
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !ct.includes('text/html')) {
          const parsed = (await res.json()) as Partial<DesktopReleaseMetadata>;
          if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
            resolvedMeta = { ...FALLBACK_METADATA, ...parsed };
          }
        }
      } catch {
        // Keep honest fallback metadata when static metadata hasn't been uploaded yet
      }

      if (cancelled) return;
      setMeta(resolvedMeta);

      const mainProbe = await probeInstallerBinary(resolvedMeta.downloadPath);
      if (cancelled) return;
      setProbeState(mainProbe.state);
      setProbedBytes(mainProbe.contentLength);

      if (resolvedMeta.portableDownloadPath) {
        const portProbe = await probeInstallerBinary(resolvedMeta.portableDownloadPath);
        if (!cancelled) {
          setPortableReady(portProbe.state === 'ready');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const effectiveSizeBytes = useMemo(
    () => (typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0 ? meta.sizeBytes : probedBytes),
    [meta.sizeBytes, probedBytes]
  );

  const hashCheckCommand = useMemo(
    () => `Get-FileHash ".\\${meta.installerFilename}" -Algorithm SHA256`,
    [meta.installerFilename]
  );

  const handleCopy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus(`${label} copied to clipboard.`);
    } catch {
      setCopyStatus(`Unable to copy automatically — please select and copy the ${label}.`);
    }
  };

  return (
    <div className="bb-dl-page">
      <header className="bb-dl-header">
        <div className="bb-dl-header-inner">
          <nav className="bb-dl-topbar" aria-label="Download page navigation">
            <div className="bb-dl-brand">
              <img src={barakahIcon} alt="Barakah Bepaar Logo" className="bb-dl-brand-mark" />
              <div>
                <div className="bb-dl-brand-title">BARAKAH BEPAAR DESKTOP</div>
                <div className="bb-dl-brand-sub">Official Windows Client Distribution · {APP_VERSION_TAG}</div>
              </div>
            </div>
            <a
              href="/"
              className="bb-dl-back-link"
              onClick={(e) => {
                e.preventDefault();
                onBack();
              }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span>Back to Sign In</span>
            </a>
          </nav>

          <div className="bb-dl-hero">
            <h1>Download Barakah Bepaar for Windows</h1>
            <p className="bb-dl-hero-lead">
              Offline-first Windows POS &amp; HQ client with embedded local SQLite storage and automatic synchronization to{' '}
              <strong>{meta.defaultBackendUrl || 'https://bepaar.barakahtechnologies.com'}</strong>. No separate MySQL,
              Node.js, or PHP setup is required on shop PCs.
            </p>
          </div>
        </div>
      </header>

      <main className="bb-dl-main">
        <div className="bb-dl-grid">
          <section className="bb-dl-card bb-dl-card--primary" aria-labelledby="installer-heading">
            <h2 id="installer-heading">
              <Laptop size={20} color="#0284C7" aria-hidden="true" />
              <span>Windows Setup Installer</span>
            </h2>

            {probeState === 'ready' && (
              <div className="bb-dl-status-pill bb-dl-status-pill--ready">
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>Verified Binary Ready for Download</span>
              </div>
            )}
            {probeState === 'checking' && (
              <div className="bb-dl-status-pill bb-dl-status-pill--pending">
                <span>Checking hosted installer availability...</span>
              </div>
            )}
            {probeState === 'pending' && (
              <div className="bb-dl-status-pill bb-dl-status-pill--pending">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>Installer Binary Upload Pending on Server</span>
              </div>
            )}
            {probeState === 'html_fallback' && (
              <div className="bb-dl-status-pill bb-dl-status-pill--error">
                <ShieldAlert size={15} aria-hidden="true" />
                <span>Download Blocked — Server Returned HTML Instead of EXE</span>
              </div>
            )}

            <dl className="bb-dl-meta-list">
              <div className="bb-dl-meta-item">
                <dt>Release Version</dt>
                <dd>v{meta.version}</dd>
              </div>
              <div className="bb-dl-meta-item">
                <dt>Architecture</dt>
                <dd>{meta.architecture}</dd>
              </div>
              <div className="bb-dl-meta-item">
                <dt>Installer File Size</dt>
                <dd>{formatByteSize(effectiveSizeBytes)}</dd>
              </div>
              <div className="bb-dl-meta-item">
                <dt>Code Signing Status</dt>
                <dd>{meta.signed ? 'Signed (Valid Authenticode)' : 'Unsigned NSIS Installer'}</dd>
              </div>
            </dl>

            <div className="bb-dl-actions">
              {probeState === 'ready' ? (
                <a
                  href={meta.downloadPath}
                  download={meta.installerFilename}
                  className="bb-dl-btn-primary"
                >
                  <Download size={18} aria-hidden="true" />
                  <span>Download {meta.installerFilename}</span>
                </a>
              ) : (
                <button
                  type="button"
                  className="bb-dl-btn-primary"
                  aria-disabled="true"
                  disabled
                >
                  <Download size={18} aria-hidden="true" />
                  <span>{probeState === 'checking' ? 'Checking Installer...' : 'Installer Not Yet Uploaded'}</span>
                </button>
              )}

              {portableReady && meta.portableDownloadPath && meta.portableFilename && (
                <a
                  href={meta.portableDownloadPath}
                  download={meta.portableFilename}
                  className="bb-dl-btn-secondary"
                >
                  <Download size={16} aria-hidden="true" />
                  <span>Portable EXE</span>
                </a>
              )}
            </div>

            {probeState !== 'ready' && probeState !== 'checking' && (
              <div className="bb-dl-callout bb-dl-callout--warn" role="status">
                {probeState === 'html_fallback' ? (
                  <span>
                    The server answered <code>{meta.downloadPath}</code> with an HTML page instead of an executable file. Check
                    Hostinger <code>.htaccess</code> rewrite exclusions and verify the uploaded installer path.
                  </span>
                ) : (
                  <span>
                    This web portal is ready, but <code>{meta.downloadPath}</code> has not been uploaded to the Hostinger{' '}
                    <code>/downloads/</code> folder yet. Upload the verified installer and matching{' '}
                    <code>desktop-release.json</code> from the release bundle to enable downloads.
                  </span>
                )}
              </div>
            )}

            <h3>SHA-256 Checksum Verification</h3>
            {meta.sha256 ? (
              <div className="bb-dl-code-box">
                <code>{meta.sha256}</code>
                <button
                  type="button"
                  className="bb-dl-copy-btn"
                  onClick={() => handleCopy('SHA-256 checksum', meta.sha256 || '')}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>Copy</span>
                </button>
              </div>
            ) : (
              <div className="bb-dl-callout bb-dl-callout--info">
                Published SHA-256 checksum is awaiting installer upload (see <code>SHA256SUMS.txt</code> from the release bundle).
              </div>
            )}

            <h3>Verify on Windows PowerShell Before Running</h3>
            <div className="bb-dl-code-box">
              <code>{hashCheckCommand}</code>
              <button
                type="button"
                className="bb-dl-copy-btn"
                onClick={() => handleCopy('PowerShell verification command', hashCheckCommand)}
              >
                <Copy size={13} aria-hidden="true" />
                <span>Copy</span>
              </button>
            </div>

            <div className="bb-dl-sr-status" role="status" aria-live="polite">
              {copyStatus}
            </div>
          </section>

          <section className="bb-dl-card" aria-labelledby="install-steps-heading">
            <h2 id="install-steps-heading">
              <HardDrive size={20} color="#0F766E" aria-hidden="true" />
              <span>Installation &amp; SmartScreen Guide</span>
            </h2>

            <ol className="bb-dl-list">
              <li>
                Run <code>{meta.installerFilename}</code> and complete the wizard (<strong>Next → Next → Install → Finish</strong>).
              </li>
              <li>
                On first launch, local encrypted SQLite storage is initialized automatically inside the Windows user profile—no
                database credentials or manual setup needed.
              </li>
              <li>
                Upgrading an existing version preserves your local SQLite offline queue, cached grant, and shop settings.
              </li>
              <li>
                Sign in with your business account (<strong>SHOP1–SHOP5</strong> or <strong>ADMIN</strong>). Classic POS unlocks
                once your assigned shop catalog finishes syncing from the central server.
              </li>
            </ol>

            {!meta.signed && (
              <div className="bb-dl-callout bb-dl-callout--warn">
                <strong>Windows SmartScreen Notice (Unsigned Release):</strong> Because this build is an unsigned internal release
                installer, Windows Defender SmartScreen may display <em>&ldquo;Windows protected your PC&rdquo;</em>. First
                confirm the SHA-256 hash above, then click <strong>More info</strong> → <strong>Run anyway</strong>.
              </div>
            )}

            <h3>Supported Requirements</h3>
            <ul className="bb-dl-list">
              <li>{meta.minWindows || 'Windows 10 / Windows 11 (64-bit)'}</li>
              <li>First launch requires active HTTPS internet access to sync catalog &amp; issue offline grant.</li>
              <li>Subsequent billing continues offline if internet drops, then syncs automatically once reconnected.</li>
            </ul>
          </section>
        </div>

        <section className="bb-dl-card" aria-labelledby="multi-shop-heading">
          <h2 id="multi-shop-heading">
            <Store size={20} color="#1F4E63" aria-hidden="true" />
            <span>5-Shop &amp; HQ Deployment Architecture</span>
          </h2>
          <div className="bb-dl-grid">
            <div>
              <h3>Single Shared Installer</h3>
              <ul className="bb-dl-list">
                <li>
                  Install the exact same <code>{meta.installerFilename}</code> across HQ and Shops 1–5.
                </li>
                <li>
                  The backend URL defaults to <code>{meta.defaultBackendUrl || 'https://bepaar.barakahtechnologies.com'}</code>.
                </li>
                <li>
                  Each shop PC automatically scopes to the authenticated user&rsquo;s server-assigned shop—never mixed across
                  branches.
                </li>
              </ul>
            </div>
            <div>
              <h3>Operational Billing Safety Rules</h3>
              <ul className="bb-dl-list">
                <li>
                  <strong>One offline billing terminal per shop:</strong> Do not bill simultaneously on two disconnected offline
                  PCs for the same shop.
                </li>
                <li>
                  <strong>Pending sync protection:</strong> Always let pending offline bills finish syncing before switching shop
                  accounts or changing servers.
                </li>
                <li>
                  <ShieldCheck size={14} style={{ verticalAlign: 'text-bottom', marginRight: 4 }} aria-hidden="true" />
                  <strong>Admin visibility:</strong> Only HQ Admin logins access consolidated 5-shop reports and master edits.
                </li>
              </ul>
            </div>
          </div>
        </section>
      </main>

      <footer className="bb-dl-footer">
        <div className="bb-dl-footer-inner">
          Barakah Bepaar Retail &amp; Wholesale ERP · Barakah Tech · Web updates never overwrite installer files hosted in{' '}
          <code>/downloads/</code>.
        </div>
      </footer>
    </div>
  );
};
