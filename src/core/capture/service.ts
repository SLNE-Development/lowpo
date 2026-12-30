// Pictures of a document state without the viewport: for documents in the background, files that are open nowhere and
// a window that is hidden. Implemented by src/snapshots with a renderer of its own, registered as `services.snapshots`.
// The same state, views and options always give the same picture: nothing of the user's view goes into it. DOM-free.
import type { Bounds } from '../bounds';
import type { Culling, DocState, ScreenshotCamera, Shading, Vec3, ViewPreset } from '../types';

export const heatmaps = ['direction', 'facing', 'texel_density', 'triangle_density', 'material'] as const;
/**
 * Surfaces coloured by a measure instead of their material. `direction`: the world axis a face looks along. `facing`:
 * front blue, back red. `texel_density`: texture pixels per metre. `triangle_density`: triangles per m².
 */
export type Heatmap = (typeof heatmaps)[number];

export const explodeParts = ['objects', 'groups', 'pieces'] as const;
/** What an exploded view pulls apart; `pieces` are the connected parts of the meshes. */
export type ExplodeBy = (typeof explodeParts)[number];

/** Special views next to the presets: `eye` stands in front of the model at eye height, `inside` in its rooms. */
export type SnapshotView = ViewPreset | 'eye' | 'inside' | (ScreenshotCamera & { name?: string });

export interface SectionPlane {
  /** A point of the plane, world space. */
  point: Vec3;
  /** Points to the half that is cut away. */
  normal: Vec3;
}

export interface SnapshotMark {
  /** Triangles in world space, 9 numbers each. */
  triangles: readonly number[];
  /** #rrggbb, default red. */
  color?: string;
}

export interface SnapshotOptions {
  /** Size of every picture in pixels. */
  width: number;
  height: number;
  /** Default: material. */
  shading?: Shading;
  /**
   * Lights the materials like Unity's URP instead of a neutral studio (snapshots/unityLook.ts): `sun` = pitch and yaw of
   * its directional light, `ground` = a grey floor that takes the shadow. The background is Unity's default sky.
   */
  unity?: { sun: readonly [number, number]; intensity: number; ground: boolean };
  /** Default: none. */
  culling?: Culling;
  /** Every edge of the polygons drawn over the surfaces. */
  edges?: boolean;
  heatmap?: Heatmap;
  /** Ends of the scale of `texel_density` (pixels per m) and `triangle_density` (triangles per m²); default: from the model. */
  heatmapRange?: readonly [number, number];
  /** Cuts the model open; the cut surface is filled. */
  section?: SectionPlane;
  /** Pulls the parts away from the centre by `distance` times their offset from it (1 = twice as far). */
  explode?: { distance: number; by: ExplodeBy };
  /** Width, height and depth as dimension lines. */
  dimensions?: boolean;
  /** A 1.75 m tall figure next to the model. */
  figure?: boolean;
  /** Faces to point out; they also shine through what covers them. */
  marks?: readonly SnapshotMark[];
  hideIds?: readonly string[];
  onlyIds?: readonly string[];
  /** Frames this box instead of the whole model (presets only). */
  frame?: Bounds;
  /** Eye height of the views `eye` and `inside` above the floor, metres; default 1.62. */
  eyeHeight?: number;
  /** How many spots `inside` may turn into, one picture each; default 1. */
  insideViews?: number;
  /** Field of view of presets, degrees; default 40 (`eye` and `inside` always use 60 and 75). */
  fov?: number;
  /** #rrggbb; default a neutral grey. */
  background?: string;
  /** `pixels`: raw RGBA rows from the top, for animations and comparisons. Default: png. */
  output?: 'png' | 'pixels';
}

export interface SnapshotPicture {
  /** The view's name, e.g. `front`, `inside 2`. */
  name: string;
  camera: Required<ScreenshotCamera>;
  /** PNG, base64 without a data: prefix; empty with output `pixels`. */
  base64: string;
  pixels?: Uint8ClampedArray;
}

export interface SnapshotResult {
  pictures: SnapshotPicture[];
  width: number;
  height: number;
  /** What the pictures show, before explosion and section. Null for a model without visible faces. */
  bounds: Bounds | null;
  triangles: number;
  objects: number;
  /** m² of the filled cut, cut lines that do not close because the mesh is open there (they stay unfilled), and outlines closed over a small gap. */
  section?: { area: number; openLines: number; closedGaps: number };
  /** The scale or the entries of a heatmap. */
  legend?: Legend;
  /** What could not be shown as asked, in English. */
  warnings: string[];
}

export interface Legend {
  title: string;
  entries: { color: string; label: string }[];
  /** The entries are steps of a continuous scale. */
  scale?: boolean;
}

/** For each pixel the triangle that is seen, and its colour: two of them show where surfaces fight for the same depth. */
export interface IdPicture {
  /** Per pixel, rows from the top: index of the triangle in the soup of the state (core/capture/soup.ts) plus 1, 0 = background. */
  ids: Uint32Array;
  /** RGBA, not anti-aliased. */
  colors: Uint8ClampedArray;
}

export interface SnapshotService {
  /** Draws the views one after another. Waits for textures; everything made for the call is freed before it resolves. */
  render(state: DocState, views: readonly SnapshotView[], options: SnapshotOptions): Promise<SnapshotResult>;
  /** The visible triangle of every pixel, with the depth buffer a game would have: 24 bits between `near` and `far`. */
  pick(state: DocState, cameras: readonly Required<ScreenshotCamera>[], options: Pick<SnapshotOptions, 'width' | 'height' | 'culling' | 'hideIds' | 'onlyIds'> & { near: number; far: number }): Promise<IdPicture[]>;
}
