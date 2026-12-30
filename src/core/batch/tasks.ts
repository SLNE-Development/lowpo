// The file tasks there are. Imported for its effect, by the commands that use them and by the worker (src/batch/worker.ts).
import { checkFileTask, fixFileTask } from '../check/tasks';
import { indexFileTask } from '../fileJobs/indexTask';
import { registerFileTask } from './run';

registerFileTask('model.check', checkFileTask);
registerFileTask('model.fix', fixFileTask);
registerFileTask('files.index', indexFileTask);
