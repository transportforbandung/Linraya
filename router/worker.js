// Web Worker: loads network.json and fares.json for the current data version
// and answers plan requests. Nothing about searches leaves the device.

import { loadNetwork } from './network.mjs';
import { Planner } from './plan.mjs';

let planner = null;

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

self.onmessage = async ({ data: msg }) => {
  if (msg.type === 'init') {
    try {
      const base = new URL('../', self.location.href);
      const manifest = msg.manifest ?? await fetchJson(new URL('data/manifest.json', base), { cache: 'no-cache' });
      const [network, fares] = await Promise.all([
        fetchJson(new URL(manifest.files.network.path, base)),
        fetchJson(new URL(manifest.files.fares.path, base))
      ]);
      const t = performance.now();
      const net = loadNetwork(network);
      planner = new Planner(net, fares);
      self.postMessage({
        type: 'ready', loadMs: Math.round(performance.now() - t),
        summary: {
          networks: net.networks, placeholders: network.placeholders,
          builtAt: network.builtAt, osmBase: network.osmBase,
          paymentMethods: fares.paymentMethods, passengerClasses: fares.passengerClasses,
          faresPlaceholder: !!fares.placeholder,
          stops: net.S, patterns: net.P,
          walking: network.routing.walking
        }
      });
    } catch (e) {
      self.postMessage({ type: 'error', code: e.code ?? 'LOAD_FAILED', message: e.message });
    }
  } else if (msg.type === 'plan') {
    if (!planner) { self.postMessage({ type: 'result', id: msg.id, error: 'Data belum siap' }); return; }
    try {
      const result = planner.plan(msg.query);
      self.postMessage({ type: 'result', id: msg.id, result });
    } catch (e) {
      self.postMessage({ type: 'result', id: msg.id, error: e.message });
    }
  }
};
