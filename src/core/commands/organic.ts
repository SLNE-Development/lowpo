// Remeshing, sculpting, shape keys and natural shapes.
import { FREE_ONLY } from '../formats';
import { natureCommands } from './nature';
import type { AnyCommand } from './registry';
import { sculptCommands } from './sculpt';
import { shapeKeyCommands } from './shapeKeys';

export const organicCommands: readonly AnyCommand[] = [...sculptCommands, ...shapeKeyCommands, ...natureCommands].map((c): AnyCommand => ({ ...c, formats: FREE_ONLY }));
