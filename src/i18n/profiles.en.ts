import type { morePrimitiveParamsDe, morePrimitivesDe } from './profiles.de';

export const morePrimitivesEn: Record<keyof typeof morePrimitivesDe, string> = {
  rounded_cube: 'Rounded Cube',
  capsule: 'Capsule',
  hemisphere: 'Hemisphere',
  wedge: 'Wedge',
  pyramid: 'Pyramid',
  pipe: 'Pipe',
  grid: 'Grid',
  stairs: 'Stairs',
  ramp: 'Ramp',
  spiral_stairs: 'Spiral Stairs',
  arch: 'Arch',
};

export const morePrimitiveParamsEn: Record<keyof typeof morePrimitiveParamsDe, string> = {
  bevel: 'Bevel',
  bevelSegments: 'Bevel Segments',
  cellsX: 'Cells X',
  cellsZ: 'Cells Z',
  steps: 'Steps',
  stepHeight: 'Step Height',
  stepDepth: 'Step Depth',
  length: 'Length',
  rise: 'Rise',
  landing: 'Landing',
  turn: 'Total Turn',
  legHeight: 'Leg Height',
};
