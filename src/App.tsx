import React, { useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { ScriptEditor } from './components/ScriptEditor';
import { PrompterView } from './components/PrompterView';
import { RemoteControllerView } from './components/RemoteControllerView';
import { MirrorDisplayView } from './components/MirrorDisplayView';
import { parseScriptFromHash } from './services/scriptShare';
import { receiveScriptViaP2P } from './services/remoteSync';
import { useTeleprompterStore } from './store/useTeleprompterStore';

type PairedViewMode = 'none' | 'remote' | 'display';

function getInitialPairedView(): { mode: PairedViewMode; code: string } {
  if (typeof window === 'undefined') return { mode: 'none', code: '' };
  const params = new URLSearchParams(window.location.search);
  if (params.has('display')) {
    return { mode: 'display', code: params.get('display') ?? '' };
  }
  if (params.has('remote')) {
    return { mode: 'remote', code: params.get('remote') ?? '' };
  }
  return { mode: 'none', code: '' };
}

export const App: React.FC = () => {
  const initialPaired = getInitialPairedView();
  const [inPrompter, setInPrompter] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [pairedMode, setPairedMode] = useState<PairedViewMode>(initialPaired.mode);
  const [pairedRoomCode, setPairedRoomCode] = useState(initialPaired.code);
  const [importToast, setImportToast] = useState('');

  const createScript = useTeleprompterStore((s) => s.createScript);
  const syncDeviceProfile = useTeleprompterStore((s) => s.syncDeviceProfile);

  // Sync per-device layout profile (mobile / tablet / desktop) on viewport resize
  useEffect(() => {
    const onResize = () => syncDeviceProfile();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [syncDeviceProfile]);

  // Automatically import scripts shared via QR code (#import=...) OR WebRTC P2P (?receive=...)
  useEffect(() => {
    const checkHashImport = async () => {
      if (!window.location.hash.startsWith('#import=')) return;
      const decoded = await parseScriptFromHash(window.location.hash);
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search
      );
      if (decoded) {
        createScript(decoded.title, decoded.content);
        setPairedMode('none');
        setImportToast(`已自動匯入講稿：《${decoded.title}》`);
        window.setTimeout(() => setImportToast(''), 4200);
      }
    };

    const checkP2PReceive = async () => {
      const params = new URLSearchParams(window.location.search);
      const code = params.get('receive');
      if (!code) return;
      params.delete('receive');
      const nextSearch = params.toString() ? `?${params.toString()}` : '';
      window.history.replaceState(
        null,
        '',
        window.location.pathname + nextSearch + window.location.hash
      );

      setImportToast('正在透過 P2P 接收完整講稿…');
      const payload = await receiveScriptViaP2P(code);
      if (payload) {
        createScript(payload.title, payload.content);
        setPairedMode('none');
        setImportToast(`已接收完整長稿：《${payload.title}》`);
      } else {
        setImportToast('接收講稿逾時，請確認傳送端 QR 視窗仍保持開啟');
      }
      window.setTimeout(() => setImportToast(''), 4500);
    };

    void checkHashImport();
    void checkP2PReceive();
    window.addEventListener('hashchange', checkHashImport);
    return () => window.removeEventListener('hashchange', checkHashImport);
  }, [createScript]);

  const exitPairedMode = () => {
    setPairedMode('none');
    setPairedRoomCode('');
    const url = new URL(window.location.href);
    url.searchParams.delete('remote');
    url.searchParams.delete('display');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  };

  if (pairedMode === 'remote') {
    return (
      <RemoteControllerView
        initialRoomCode={pairedRoomCode}
        onSwitchToDisplay={(code) => {
          setPairedRoomCode(code);
          setPairedMode('display');
        }}
        onExitRemote={exitPairedMode}
      />
    );
  }

  if (pairedMode === 'display') {
    return (
      <MirrorDisplayView
        initialRoomCode={pairedRoomCode}
        onSwitchToRemote={(code) => {
          setPairedRoomCode(code);
          setPairedMode('remote');
        }}
        onExit={exitPairedMode}
      />
    );
  }

  if (inPrompter) {
    return <PrompterView onExit={() => setInPrompter(false)} />;
  }

  return (
    <div className="relative flex h-[100dvh] w-screen overflow-hidden bg-[#0a0c10] pt-[var(--pwa-safe-top)] pb-[var(--pwa-safe-bottom)] text-slate-100">
      <Sidebar
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onOpenRemote={() => {
          setMobileMenuOpen(false);
          setPairedRoomCode('');
          setPairedMode('remote');
        }}
        onOpenMirrorDisplay={() => {
          setMobileMenuOpen(false);
          setPairedRoomCode('');
          setPairedMode('display');
        }}
      />
      <ScriptEditor
        onOpenMobileMenu={() => setMobileMenuOpen(true)}
        onStartPrompter={() => setInPrompter(true)}
      />

      {importToast && (
        <div className="fixed bottom-5 left-4 right-4 z-50 flex items-center justify-center gap-2 rounded-xl border border-emerald-400/40 bg-[#10201b] px-4 py-3 text-sm font-medium text-emerald-200 shadow-2xl sm:left-auto sm:right-5">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span className="truncate">{importToast}</span>
        </div>
      )}
    </div>
  );
};

export default App;
