const ATTEMPT_PREFIX = 'vyavastha-bill-attempt';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE_HASH_PATTERN = /^[0-9a-f]{64}$/i;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateAttempt(attempt, projectId, operation, sourceHash, requireUpdatedAt = false) {
  if (!isRecord(attempt) || attempt.version !== 1) return false;
  if (!UUID_PATTERN.test(projectId || '') || attempt.projectId !== projectId) return false;
  if (!['inward', 'outward'].includes(operation) || attempt.operation !== operation) return false;
  if (!SOURCE_HASH_PATTERN.test(sourceHash || '') || attempt.sourceHash !== sourceHash) return false;
  if (typeof attempt.requestSignature !== 'string' || !attempt.requestSignature.trim()) return false;
  if (typeof attempt.idempotencyKey !== 'string' || !UUID_PATTERN.test(attempt.idempotencyKey)) return false;
  if (typeof attempt.inputSignature !== 'string' || !attempt.inputSignature.trim()) return false;
  if (!['pending', 'completed', 'rejected'].includes(attempt.status)) return false;
  if (!Number.isFinite(attempt.createdAt) || attempt.createdAt <= 0
    || (requireUpdatedAt && (!Number.isFinite(attempt.updatedAt) || attempt.updatedAt <= 0))
    || (attempt.updatedAt !== undefined && (!Number.isFinite(attempt.updatedAt) || attempt.updatedAt <= 0))) return false;
  if (!Array.isArray(attempt.rows) || attempt.rows.length === 0
    || attempt.rows.some((row) => !isRecord(row) || typeof row.id !== 'string' || !row.id.trim())) return false;
  if (!Array.isArray(attempt.rpcItems)) return false;
  // A bill cannot be processed with zero rows. Treat an empty payload as
  // malformed history instead of silently interpreting it as no prior attempt.
  if (attempt.rpcItems.length === 0 || attempt.rpcItems.some((item) => (
    !isRecord(item)
    || !Object.prototype.hasOwnProperty.call(item, 'product_id')
    || typeof item.name !== 'string' || !item.name.trim()
    || typeof item.unit !== 'string' || !item.unit.trim()
    || item.qty === undefined || item.qty === null
  ))) return false;
  if (!isRecord(attempt.confirmedSelections)
    || Object.values(attempt.confirmedSelections).some((productId) => typeof productId !== 'string' || !UUID_PATTERN.test(productId))) return false;
  if (attempt.matchReview !== null && attempt.matchReview !== undefined) {
    const review = attempt.matchReview;
    if (!isRecord(review)
      || review.projectId !== projectId
      || (review.rowSignature !== undefined && review.rowSignature !== attempt.inputSignature)
      || !Array.isArray(review.products)
      || !Array.isArray(review.aliasesByName)
      || !Array.isArray(review.resolvedProductIds)
      || !Array.isArray(review.reviewItems)
      || review.products.some((product) => !isRecord(product) || !UUID_PATTERN.test(product.id || '') || typeof product.name !== 'string')
      || review.aliasesByName.some((entry) => !Array.isArray(entry) || entry.length !== 2
        || typeof entry[0] !== 'string' || !Array.isArray(entry[1])
        || entry[1].some((aliasEntry) => !Array.isArray(aliasEntry) || aliasEntry.length !== 2
          || !UUID_PATTERN.test(aliasEntry[0] || '') || typeof aliasEntry[1] !== 'string'))
      || review.resolvedProductIds.some((entry) => !Array.isArray(entry) || entry.length !== 2
        || typeof entry[0] !== 'string'
        || (entry[1] !== null && (typeof entry[1] !== 'string' || !UUID_PATTERN.test(entry[1]))))
      || review.reviewItems.some((item) => !isRecord(item) || typeof item.itemId !== 'string'
        || typeof item.billName !== 'string' || !Array.isArray(item.candidates)
        || item.candidates.some((candidate) => !isRecord(candidate)
          || !UUID_PATTERN.test(candidate.productId || '') || typeof candidate.productName !== 'string'
          || !['alias', 'current product name'].includes(candidate.matchedBy)))) return false;
  }
  return true;
}

export const billRowsSignature = (items) => JSON.stringify(items.map((item) => ({
  name: String(item.name ?? ''),
  qty: String(item.qty ?? ''),
  unit: String(item.unit ?? ''),
  price: String(item.price ?? ''),
  requestedQty: String(item.requestedQty ?? ''),
  issuedQty: String(item.issuedQty ?? ''),
  isAmbiguous: Boolean(item.isAmbiguous)
})));

const storageKey = (projectId, operation, sourceHash) =>
  `${ATTEMPT_PREFIX}:${projectId}:${operation}:${sourceHash}`;

export function loadBillAttempts(projectId, operation, sourceHash) {
  let storage;
  let serialized;
  try {
    storage = globalThis.localStorage;
    serialized = storage.getItem(storageKey(projectId, operation, sourceHash));
  } catch {
    throw new Error('Saved bill retry data could not be accessed. No new request was started.');
  }

  if (serialized === null) return [];

  let attempts;
  try {
    attempts = JSON.parse(serialized);
  } catch {
    throw new Error('Saved bill retry data is corrupted. It was left unchanged, and no new request was started.');
  }

  if (!Array.isArray(attempts) || attempts.some((attempt) => !validateAttempt(attempt, projectId, operation, sourceHash, true))) {
    throw new Error('Saved bill retry data has an invalid structure. It was left unchanged, and no new request was started.');
  }

  return attempts;
}

export function findBillRequestAttempt(projectId, operation, sourceHash, requestSignature) {
  return loadBillAttempts(projectId, operation, sourceHash)
    .filter((attempt) => attempt.requestSignature === requestSignature)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0] || null;
}

export function findLatestBillAttempt(projectId, operation, sourceHash) {
  const attempts = loadBillAttempts(projectId, operation, sourceHash)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return attempts.find((attempt) => attempt.status !== 'rejected') || attempts[0] || null;
}

export function saveBillAttempt(attempt) {
  if (!validateAttempt(attempt, attempt?.projectId, attempt?.operation, attempt?.sourceHash)) {
    throw new Error('The bill retry attempt is incomplete or invalid. No request was started.');
  }
  const key = storageKey(attempt.projectId, attempt.operation, attempt.sourceHash);
  const attempts = loadBillAttempts(attempt.projectId, attempt.operation, attempt.sourceHash)
    .filter((saved) => saved.requestSignature !== attempt.requestSignature);
  attempts.push({ ...attempt, updatedAt: Date.now() });

  // Persist before the RPC. If this fails, processing must not start because a
  // later retry could not reproduce the same confirmed request.
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(attempts));
  } catch {
    throw new Error('Saved bill retry data could not be written. The existing retry record was left unchanged.');
  }
}

export function billAttemptSignature(projectId, operation, sourceHash, imagePath, items, inputSignature) {
  return JSON.stringify({ projectId, operation, sourceHash, imagePath, items, inputSignature });
}
