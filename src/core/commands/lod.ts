// Levels of detail, collision shapes and comparing models.
import { colliderGenerate } from './colliderGenerate';
import { lodGenerate } from './lodGenerate';
import type { AnyCommand } from './registry';

export const lodCommands: readonly AnyCommand[] = [lodGenerate, colliderGenerate];
