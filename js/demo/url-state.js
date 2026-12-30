// Viewer permalink decoding/encoding, colormap lookup and camera clamping helpers.

import { COLORMAPS, colormapIndex } from '../shared/colormaps.js';
import { defaultProductIndex } from '../shared/products.js';
import { MAX_SCALE } from './input.js';
import { decodeView, encodeView } from './permalink.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function isValidColormap(index) {
  return Boolean(COLORMAPS[index]);
}

export function composeQuery(...parts) {
  const query = parts.filter(Boolean).join('&');
  return query ? `?${query}` : location.pathname;
}

export function clampCamera(store, fitScale, current, { zoom, center }) {
  const level = store.levels[0];
  const scale = zoom === undefined
    ? current.scale
    : clamp(zoom * (window.devicePixelRatio || 1), fitScale * 0.5, MAX_SCALE);
  return {
    cx: center ? clamp(center.col, 0, level.width) : current.cx,
    cy: center ? clamp(center.row, 0, level.height) : current.cy,
    scale,
  };
}

export function restoreInitialCamera(store, fitScale, { zoom, center }) {
  const level = store.levels[0];
  return clampCamera(store, fitScale, { cx: level.width / 2, cy: level.height / 2, scale: fitScale }, { zoom, center });
}

export function decodeInitialView(viewSearch, store, products, bandNames) {
  if (!viewSearch) return {};
  const view = decodeView(viewSearch, {
    count: store.times.length,
    productIds: products.filter((p) => p.available).map((p) => p.id),
    bands: bandNames,
    transform: store.transform,
  });
  return {
    ...view,
    colormap: view.colormapId === undefined ? undefined : colormapIndex(view.colormapId),
  };
}

export function encodeViewerState(viewer, { atFit, usesLinearRange }) {
  const { cx, cy, scale } = viewer.camera;
  const product = viewer.products[viewer.productIndex];
  return encodeView(
    {
      t: viewer.t === 0 ? null : viewer.t,
      productId: viewer.productIndex === defaultProductIndex(viewer.products) ? null : product.id,
      bandName: product.id === 'band' && viewer.bandChoice !== 0 ? viewer.bands[viewer.bandChoice].name : null,
      range: usesLinearRange ? viewer.stretchRange : null,
      colormapId: product.id === 'band' && viewer.colormap !== 0 ? COLORMAPS[viewer.colormap].id : null,
      zoom: atFit ? null : scale / (window.devicePixelRatio || 1),
      center: atFit ? null : { col: cx, row: cy },
    },
    { transform: viewer.store.transform },
  );
}
