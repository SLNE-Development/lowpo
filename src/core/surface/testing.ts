// An editor without a window for the tests of the surface commands.
import { createExporter, createImporter } from '../../io';
import { createImagingService } from '../../imaging/service';
import { commandsById } from '../commands';
import { runCommand, type CommandContext } from '../commands/registry';
import { activeDoc, createAppState } from '../state';
import type { ImageOps } from '../../io/imageOps';
import type { AppState, DocState, PolyMesh, Services, Texture } from '../types';
import type { Image } from './common';

export function testEditor(services: Partial<Services> = {}) {
  let app: AppState = createAppState();
  const imaging = createImagingService();
  const ops = {} as ImageOps;
  const ctx: CommandContext = {
    get: () => app,
    set: (update) => (app = update(app)),
    services: { viewport: null, exporter: createExporter(ops), importer: createImporter(ops), imaging, ...services },
  };
  const state = (): DocState => activeDoc(app).state;
  return {
    ctx,
    imaging,
    state,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async run(id: string, params?: unknown): Promise<any> {
      const def = commandsById.get(id);
      if (!def) throw new Error(`Unknown command ${id}`);
      return runCommand(def, ctx, params);
    },
    mesh: (id: string): PolyMesh => state().objects[id].mesh,
    undoSteps: () => activeDoc(app).past.length,
    /** The pixels of a texture of the document. */
    pixels: (id: string): Promise<Image> => imaging.pixels(state().textures[id]),
    /** Adds a texture whose pixels `color(x, y)` gives (y down). */
    async texture(name: string, width: number, height: number, color: (x: number, y: number) => readonly number[]): Promise<Texture> {
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set([...color(x, y), 255].slice(0, 4), (y * width + x) * 4);
      const data = await imaging.encode!(pixels, width, height);
      const { id } = (await runCommand(commandsById.get('texture.add')!, ctx, { name, mimeType: 'image/png', data, width, height })) as { id: string };
      return state().textures[id];
    },
  };
}
