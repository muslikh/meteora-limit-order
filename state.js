// State persisten: order aktif + histori. File: orders.json
import fs from "fs";
import { repoPath } from "./repo-root.js";

const PATH = repoPath("orders.json");

function load() {
  try {
    return JSON.parse(fs.readFileSync(PATH, "utf8"));
  } catch {
    return { orders: {}, closed: [], nextId: 1 };
  }
}

function save(state) {
  const tmp = `${PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, PATH);
}

export function getState() { return load(); }

export function activeOrders() {
  const s = load();
  return Object.values(s.orders).filter((o) => !o.closed);
}

export function addOrder(order) {
  const s = load();
  const id = s.nextId++;
  const rec = { id, ...order, createdAt: new Date().toISOString(), closed: false };
  s.orders[id] = rec;
  save(s);
  return rec;
}

export function updateOrder(id, patch) {
  const s = load();
  if (!s.orders[id]) return null;
  s.orders[id] = { ...s.orders[id], ...patch, updatedAt: new Date().toISOString() };
  save(s);
  return s.orders[id];
}

export function closeOrder(id, reason, result = null) {
  const s = load();
  const o = s.orders[id];
  if (!o) return null;
  o.closed = true;
  o.closedAt = new Date().toISOString();
  o.closeReason = reason || "manual";
  if (result) o.closeResult = result;
  s.closed.push(o);
  delete s.orders[id];
  save(s);
  return o;
}

export function findOrderByPosition(position) {
  return Object.values(load().orders).find((o) => o.position === position) || null;
}

export function closedOrders(limit = 20) {
  return load().closed.slice(-limit).reverse();
}
