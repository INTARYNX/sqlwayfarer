'use strict';

// Connections a pool may hold at the same time. Each query tab keeps one for
// itself (see QuerySession), so the drivers' default (10) would leave none to
// the Explorer after a few tabs.
const POOL_MAX = 32;

module.exports = { POOL_MAX };
