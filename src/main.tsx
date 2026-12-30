import { isTauri } from '@tauri-apps/api/core';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initPreferences } from './app/preferences';
import { installCommandJobs } from './app/commandJobs';
import { installServices } from './app/services';
import { startUpdater, updateService } from './app/updater';
import { startNativeJobs } from './bridge/nativeJobs';
import { startRecentTracking } from './bridge/recentFiles';
import { startStartupFiles } from './bridge/startupFiles';
import { installShellWatch } from './ui/shellState';
import { execute, services, useApp } from './app/store';
import { startAssetWatch } from './bridge/assets';
import { startMcpBridge } from './bridge/mcp';
import { initModifiers } from './core/modifiers/evaluate';
import { syncDocumentLanguage } from './i18n';
import { initMinecraftAssets } from './mcassets';
import { installTextureLibrary, startLibraryWatch } from './texlib';
import { registerStudioPanels } from './ui/studio/studioPanels';
import { App } from './ui/App';
import { AppErrorBoundary } from './ui/ErrorFallbacks';
import { registerModelFileOpeners } from './ui/modelImport/modelImportActions';
import { installModelDrop } from './ui/modelImport/modelImportFlows';
import { installCloseGuard } from './ui/closeGuard';
import { installNativeMenuGuard } from './ui/nativeMenu';
import { initAreaEffects } from './app/areaEffects';
import { initLayout } from './ui/layout/layoutStore';
import { registerBuiltInPanels } from './ui/layout/panels';
import { notifyError } from './ui/toast';
import { installAgentTools } from './ui/agentTools/install';
import './index.css';

initPreferences();
syncDocumentLanguage();
installServices();
startAssetWatch();
registerModelFileOpeners();
installModelDrop();
initMinecraftAssets();
installTextureLibrary(services);
if (services.textureLibrary) startLibraryWatch();
services.updater = updateService;
installCommandJobs();
installShellWatch();
startNativeJobs().catch(notifyError);
startMcpBridge().catch(notifyError);
installCloseGuard();
// The browser build keeps its menu; there `beforeunload` asks before a reload.
if (isTauri()) installNativeMenuGuard();
startRecentTracking();
startStartupFiles().catch(notifyError);
startUpdater().catch(notifyError);
// Panels are registered before the stored layout is loaded, so that it is fitted to them.
registerBuiltInPanels();
installAgentTools();
registerStudioPanels();
initLayout();
initAreaEffects();
// Boolean modifiers need their WASM kernel; everything else works without waiting for it.
// Once it is loaded, notify the store's subscribers so the viewport re-evaluates objects with booleans.
initModifiers().then(() => useApp.setState((app) => ({ ...app })), notifyError);

if (import.meta.env.DEV) {
  (window as unknown as { __lowpo: unknown }).__lowpo = { execute, useApp, services };
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
