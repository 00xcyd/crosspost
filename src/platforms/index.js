import * as x from './x.js';
import * as bluesky from './bluesky.js';
import * as linkedin from './linkedin.js';
import * as reddit from './reddit.js';

export const platforms = { x, bluesky, linkedin, reddit };
export const platformOrder = ['x', 'bluesky', 'linkedin', 'reddit'];
export const platformLabels = {
  x: 'X',
  bluesky: 'Bluesky',
  linkedin: 'LinkedIn',
  reddit: 'Reddit',
};

export function getPlatform(id) {
  return platforms[id];
}
