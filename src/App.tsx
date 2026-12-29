import React, { useState } from 'react';
import { Sidebar } from './components/Sidebar';
import { ScriptEditor } from './components/ScriptEditor';
import { PrompterView } from './components/PrompterView';

export const App: React.FC = () => {
  const [inPrompter, setInPrompter] = useState(false);

  if (inPrompter) {
    return <PrompterView onExit={() => setInPrompter(false)} />;
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0a0c10] text-slate-100">
      <Sidebar />
      <ScriptEditor onStartPrompter={() => setInPrompter(true)} />
    </div>
  );
};

export default App;
