// What commands need from outside core. The editor (main.tsx) and the command line (src/cli) both start with this, so
// that a command finds the same services in either.
import { createAgentToolsService } from '../agentTools';
import { createBaker } from '../bake';
import { createBatchService } from '../batch';
import { createFileJobsService } from '../batch/fileJobs';
import { createAssetFileService } from '../bridge/assets';
import { createFontService } from '../bridge/fonts';
import { createModelFileService } from '../bridge/javaModels';
import { imaging } from '../imaging';
import { createExporter, createImporter } from '../io';
import { createRenderer } from '../render';
import { createSnapshotService } from '../snapshots';
import { createAutoWeightsService } from './autoWeights';
import { jobService } from './jobs';
import { createMeshWorkerService } from './meshWorker';
import { services } from './store';
import { createUvUnwrapService } from './uvUnwrap';

export function installServices(): void {
  services.exporter = createExporter();
  services.importer = createImporter();
  services.imaging = imaging;
  services.baker = createBaker();
  services.renderer = createRenderer();
  services.fonts = createFontService();
  services.modelFiles = createModelFileService();
  services.assetFiles = createAssetFileService();
  services.batch = createBatchService();
  services.fileJobs = createFileJobsService();
  services.snapshots = createSnapshotService();
  services.jobs = jobService;
  services.autoWeights = createAutoWeightsService();
  services.uvUnwrap = createUvUnwrapService();
  services.meshWorker = createMeshWorkerService();
  services.agent = createAgentToolsService();
}
