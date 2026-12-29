import React, { useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { ScriptEditor } from './components/ScriptEditor';
import { PrompterView } from './components/PrompterView';
import { RemoteControllerView } from './components/RemoteControllerView';
import { parseScriptFromHash } from './services/scriptShare';
import { receiveScriptViaP2P } from './services/remoteSync';
import { useTeleprompterStore } from './store/useTeleprompterStore';

function getInitialRemoteCode(): { active: boolean; code: string } {
  if (typeof window === 'undefined') return { active: false, code: '' };
  const params = new URLSearchParams(window.location.search);
  if (!params.has('remote')) return { active: false, code: '' };
  return { active: true, code: params.get('remote') ?? '' };
}

export const App: React.FC = () => {
  const initialRemote = getInitialRemoteCode();
  const [inPrompter, setInPrompter] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [remoteMode, setRemoteMode] = useState(initialRemote.active);
  const [remoteRoomCode, setRemoteRoomCode] = useState(initialRemote.code);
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
        setRemoteMode(false);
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
      window.history.replaceState(null, '', window.location.pathname + nextSearch + window.location.hash);

      setImportToast('正在透過 P2P 接收完整講稿…');
      const payload = await receiveScriptViaP2P(code);
      if (payload) {
        createScript(payload.title, payload.content);
        setRemoteMode(false);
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

  const exitRemoteMode = () => {
    setRemoteMode(false);
    setRemoteRoomCode('');
    const url = new URL(window.location.href);
    url.searchParams.delete('remote');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  };

  if (remoteMode) {
    return (
      <RemoteControllerView
        initialRoomCode={remoteRoomCode}
        onExitRemote={exitRemoteMode}
      />
    );
  }

  if (inPrompter) {
    return <PrompterView onExit={() => setInPrompter(false)} />;
  }

  return (
    <div className="relative flex h-[100dvh] w-screen overflow-hidden bg-[#0a0c10] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-slate-100">
      <Sidebar
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onOpenRemote={() => {
          setMobileMenuOpen(false);
          setRemoteRoomCode('');
          setRemoteMode(true);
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
