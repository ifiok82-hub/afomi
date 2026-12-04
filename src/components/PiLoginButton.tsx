import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { getPiEnvironmentDiagnostics, signInWithPi } from '../lib/piAuth';

export default function PiLoginButton({
  onSignedIn,
}: {
  onSignedIn?: (u: { uid: string; username: string }) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const isAuthInProgress =
    loading || (typeof window !== 'undefined' && Boolean(window.__afomi_authing));

  async function handle() {
    if (isAuthInProgress) return;
    setLoading(true);
    setError('');
    setStatus('Waiting for Pi authentication.');
    try {
      const s = await signInWithPi((diagStatus) => setStatus(diagStatus));
      setStatus('Authentication successful.');
      onSignedIn?.({ uid: s.uid, username: s.username });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Pi login failed';
      setStatus('');
      setError(message || 'Pi login failed');
    } finally {
      setLoading(false);
    }
  }

  const diag = getPiEnvironmentDiagnostics();

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={handle}
        disabled={isAuthInProgress}
        className="w-full min-h-[48px] px-4 py-3.5 rounded-2xl bg-[#6A1B9A] hover:bg-[#581482] disabled:opacity-60 text-white font-bold text-sm flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
      >
        {isAuthInProgress ? (
          <Loader2 className="w-5 h-5 animate-spin text-[#FFC107]" />
        ) : (
          <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-[#FFC107] text-[#2B1F00] font-extrabold text-xs">
            π
          </span>
        )}
        <span>{isAuthInProgress ? status || 'Waiting for Pi...' : 'Login with Pi'}</span>
      </button>
      <p className="text-[11px] text-[#645E72]">
        {status ||
          (diag.sdkLoaded
            ? diag.initialized
              ? 'Pi SDK ready.'
              : 'Initializing Pi.'
            : 'Pi SDK loading.')}{' '}
        · Env: {diag.sandbox ? 'Sandbox' : 'Pi Testnet'}
      </p>
      {error && <p className="text-xs font-medium text-rose-600">{error}</p>}
    </div>
  );
}
