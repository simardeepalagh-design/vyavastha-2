import { useState, useContext, useRef } from 'react';
import { 
  UploadCloud, 
  FileText, 
  CheckCircle2, 
  Loader2, 
  Plus, 
  Trash2, 
  Lightbulb, 
  Ruler, 
  ShieldCheck, 
  AlertTriangle
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../supabase';
import { ProjectContext } from '../context/ProjectContext';
import * as XLSX from "xlsx";
import Papa from "papaparse";
import { extractExcelWithGemini } from "../services/geminiExcel";
import { resolveItemQuantity } from "../services/quantityResolver";
import { isLowStock } from "../services/stockStatus";
import { billAttemptSignature, billRowsSignature, findBillRequestAttempt, findLatestBillAttempt, saveBillAttempt } from "../services/billProcessingAttempt";
import { getBillPreviewUrl } from "../services/billStorage";

async function notifyLowStockEmail(productId, projectId, qty, threshold) {
  if (!isLowStock(qty, threshold)) return;
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const response = await fetch('/api/send-low-stock-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionData.session?.access_token || ''}`
      },
      body: JSON.stringify({ productId, projectId })
    });
    if (!response.ok) console.error('Low-stock email request failed:', await response.text());
  } catch (emailError) {
    console.error('Low-stock email request failed:', emailError);
  }
}

const normalizeProductLabel = (value) => (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
const isDefiniteRpcRejection = (rpcError) => {
  const code = String(rpcError?.code || '');
  return code.startsWith('22') || code.startsWith('23') || code === '42501' || code === 'P0001';
};

export default function StockFlow({ type }) {
  const [step, setStep] = useState(1); // 1: Upload, 2: Loading, 3: Confirm, 4: Success, 5: Processing DB
  const [items, setItems] = useState([]);
  const [error, setError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [billImageUrl, setBillImageUrl] = useState(null);
  const [billImagePath, setBillImagePath] = useState(null);
  const [billFileType, setBillFileType] = useState(null); // 'pdf' | 'image' | null
  const [billSourceHash, setBillSourceHash] = useState(null);
  const [retryAttempt, setRetryAttempt] = useState(null);
  const [pendingMatchReview, setPendingMatchReview] = useState(null);
  const [matchSelections, setMatchSelections] = useState({});
  const [completionSaveError, setCompletionSaveError] = useState(null);
  const itemIdCounter = useRef(0);
  const navigate = useNavigate();
  const { currentProject } = useContext(ProjectContext);

  const currentProjectId = currentProject?.id;

  const isAdd = type === 'add';
  const title = isAdd ? "Upload Bill to Add Stock" : "Upload Bill to Deduct Stock";
  const confirmTitle = isAdd ? "Confirm Extracted Items" : "Confirm Items to Deduct";

  const createItemId = () => `bill-item-${++itemIdCounter.current}`;
  const assignStableItemIds = (importedItems) => importedItems.map((item) => ({
    ...item,
    id: createItemId()
  }));

  const serializeMatchReview = (review) => review && ({
    projectId: review.projectId,
    rowSignature: review.rowSignature,
    products: review.products,
    aliasesByName: [...review.aliasesByName.entries()].map(([name, aliases]) => [name, [...aliases.entries()]]),
    resolvedProductIds: [...review.resolvedProductIds.entries()],
    reviewItems: review.reviewItems
  });

  const restoreMatchReview = (review, savedRowSignature) => review && ({
    ...review,
    rowSignature: review.rowSignature || savedRowSignature,
    aliasesByName: new Map(review.aliasesByName.map(([name, aliases]) => [name, new Map(aliases)])),
    resolvedProductIds: new Map(review.resolvedProductIds)
  });

  const restoreBillAttempt = async (sourceHash) => {
    const attempt = findLatestBillAttempt(currentProjectId, isAdd ? 'inward' : 'outward', sourceHash);
    if (!attempt) return false;
    if (!Array.isArray(attempt.rpcItems) || attempt.rpcItems.length === 0) {
      throw new Error('The saved bill retry has no bill rows. Its retry data was left unchanged, and no request was started.');
    }
    if (attempt.inputSignature !== billRowsSignature(attempt.rows)) {
      throw new Error('Saved bill retry data does not match its original rows. It was left unchanged; please contact an administrator before submitting this bill again.');
    }

    const highestItemId = attempt.rows.reduce((highest, item) => {
      const match = String(item.id || '').match(/^bill-item-(\d+)$/);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    itemIdCounter.current = highestItemId;
    setItems(attempt.rows);
    setBillSourceHash(sourceHash);
    setBillImagePath(attempt.billImagePath || null);
    setBillFileType(attempt.billFileType || null);
    setRetryAttempt(attempt);
    setPendingMatchReview(restoreMatchReview(attempt.matchReview, attempt.inputSignature));
    setMatchSelections(attempt.confirmedSelections || {});

    if (attempt.billImagePath) {
      try {
        setBillImageUrl(await getBillPreviewUrl(attempt.billImagePath));
      } catch (previewError) {
        console.error('Could not restore bill preview:', previewError);
        setBillImageUrl(null);
      }
    }
    setStep(3);
    return true;
  };

  const compressImage = (file) => {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith('image/')) {
        resolve(file); // skip compression for PDFs
        return;
      }

      const img = new Image();
      const reader = new FileReader();

      reader.onerror = () => reject(new Error('The selected image could not be read. Please choose it again.'));
      reader.onload = (e) => {
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas');
            const maxWidth = 1400;
            const scale = Math.min(1, maxWidth / img.width);

            canvas.width = img.width * scale;
            canvas.height = img.height * scale;

            const ctx = canvas.getContext('2d');
            if (!ctx || !canvas.width || !canvas.height) throw new Error('The selected image could not be prepared for compression.');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            const encode = (quality) => new Promise((done, fail) => {
              try {
                canvas.toBlob((blob) => blob ? done(blob) : fail(new Error('Image encoding failed.')), 'image/jpeg', quality);
              } catch (encodeError) {
                fail(encodeError);
              }
            });
            (async () => {
              let blob = await encode(0.78);
              while (blob.size > 3_000_000 && canvas.width > 700) {
                canvas.width = Math.round(canvas.width * 0.8);
                canvas.height = Math.round(canvas.height * 0.8);
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                blob = await encode(0.68);
              }
              resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }));
            })().catch((compressionError) => reject(new Error(compressionError.message || 'Image compression failed. Please choose another image.')));
          } catch (compressionError) {
            reject(new Error(compressionError.message || 'Image compression failed. Please choose another image.'));
          }
        };

        img.onerror = () => reject(new Error('The selected image could not be decoded. Please choose another image.'));
        img.src = e.target.result;
      };

      reader.onabort = () => reject(new Error('Reading the selected image was cancelled. Please choose it again.'));
      reader.readAsDataURL(file);
    });
  };

  // Detect file type up-front from the ORIGINAL file
  const getFileKind = (file) => {
    const mime = (file.type || '').toLowerCase();

    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('image/')) return 'image';

    const ext = file.name.split('.').pop()?.toLowerCase();

    if (ext === 'pdf') return 'pdf';

    if (
      ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)
    ) {
      return 'image';
    }

    return null;
  };

  const calculateFileHash = async (file) => {
    const arrayBuffer = await file.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  };

  const getBillSourceHash = async (file) => {
    try {
      return await calculateFileHash(file);
    } catch (err) {
      console.error('Could not fingerprint bill file:', err);
      return null;
    }
  };

  const resetForNewUpload = (fileType = null) => {
    setError(null);
    setItems([]);
    setBillImageUrl(null);
    setBillImagePath(null);
    setBillFileType(fileType);
    setBillSourceHash(null);
    setRetryAttempt(null);
    setPendingMatchReview(null);
    setMatchSelections({});
    setCompletionSaveError(null);
    setStep(2);
  };

  const uploadBillImage = async (file) => {
    if (!currentProjectId) {
      throw new Error('No project selected');
    }

    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 8);
    const uniqueFileName = currentProjectId + '/' + timestamp + '_' + random + '_' + file.name;

    const { error: uploadError } = await supabase.storage
      .from('bills')
      .upload(uniqueFileName, file, {
        upsert: true,
        contentType: file.type || undefined,
      });

    if (uploadError) {
      console.error('Supabase upload error:', uploadError);
      throw new Error(`Upload failed: ${uploadError.message}`);
    }

    return {
      objectPath: uniqueFileName,
      previewUrl: await getBillPreviewUrl(uniqueFileName)
    };
  };

  const callBillExtraction = async (base64, mimeType) => {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error('Please sign in again before scanning a bill.');
    const request = () => fetch('/api/extract-bill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ base64, mimeType }),
    });
    let response = await request();
    if (response.status === 429) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      response = await request();
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not read bill. Please try again.');
    return payload.items;
  };

  const handleFileUpload = async (e) => {
    const input = e.currentTarget;
    const file = input.files?.[0];

    if (!file) return;
    input.value = '';

    if (!currentProjectId) {
      alert(
        'No project selected. Please contact your administrator.'
      );
      return;
    }

    resetForNewUpload(getFileKind(file));
    const sourceHash = await getBillSourceHash(file);
    if (!sourceHash) {
      setError('Could not verify this bill file. Please try again.');
      alert('Could not verify this bill file. Please try again.');
      setStep(1);
      return;
    }

    try {
      if (await restoreBillAttempt(sourceHash)) return;
    } catch (restoreError) {
      setError(restoreError.message || 'Saved bill retry data could not be read. No new request was started.');
      setStep(1);
      return;
    }

    setBillSourceHash(sourceHash);

    try {
        const compressedFile = await compressImage(file);
        if (compressedFile.size > 3_000_000) throw new Error('File exceeds the 3 MB upload limit. Please choose a smaller image.');
        const uploadedBill = await uploadBillImage(compressedFile);
        setBillImagePath(uploadedBill.objectPath);
        setBillImageUrl(uploadedBill.previewUrl);
        const buffer = await compressedFile.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        const mimeType = compressedFile.type || (getFileKind(file) === 'pdf' ? 'application/pdf' : 'image/jpeg');
        const parsedItems = await callBillExtraction(btoa(binary), mimeType);

        const newItems = assignStableItemIds((Array.isArray(parsedItems) ? parsedItems : []).map(
          (item) => {
            const resolved = resolveItemQuantity(item, isAdd);

            return {
              name: item.name || '',
              qty: resolved.qty,
              requestedQty: item.requested_qty ?? item.requestedQty ?? null,
              issuedQty: item.issued_qty ?? item.issuedQty ?? null,
              isAmbiguous: resolved.isAmbiguous,
              warningMessage: resolved.warningMessage || '',
              unit: item.unit !== undefined && item.unit !== null ? String(item.unit).trim() : ''
            };
          }
        ));

        if (!newItems || newItems.length === 0) {
          setError('Could not read any items from bill. Please try again.');
          alert('Could not read any items from bill. Please try again.');
          setStep('upload');
          return;
        }

        setItems(newItems);
        setStep(3);

    } catch (err) {
        console.error(
          'Gemini error:',
          err
        );

        setError(
          err.message ||
          'Could not read bill. Please try again.'
        );

        alert(
          err.message ||
          'Could not read bill. Please try again.'
        );

        setItems([]);
        setStep('upload');
    }
  };

  const handleExcelUpload = async (e) => {
    const input = e.currentTarget;
    const file = input.files?.[0];

    if (!file) return;
    input.value = '';

    if (!currentProjectId) {
      alert(
        'No project selected. Please contact your administrator.'
      );
      return;
    }

    resetForNewUpload();
    const sourceHash = await getBillSourceHash(file);
    if (!sourceHash) {
      setError('Could not verify this bill file. Please try again.');
      alert('Could not verify this bill file. Please try again.');
      setStep(1);
      return;
    }

    try {
      if (await restoreBillAttempt(sourceHash)) return;
    } catch (restoreError) {
      setError(restoreError.message || 'Saved bill retry data could not be read. No new request was started.');
      setStep(1);
      return;
    }

    setBillSourceHash(sourceHash);

    const extension =
      file.name
        .split(".")
        .pop()
        .toLowerCase();

    // ---------- CSV ----------
    if (extension === "csv") {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,

        complete: async (results) => {
          try {
            const imported =
              await extractExcelWithGemini(
                results.data,
                isAdd
              );

            if (!imported || imported.length === 0) {
              setError("Could not read any items from CSV. Please try again.");
              alert("Could not read any items from CSV. Please try again.");
              setStep('upload');
              return;
            }

            setItems(assignStableItemIds(imported));
            setStep(3);

          } catch (err) {
            console.error(err);
            setError("Unable to process CSV using Gemini.");
            alert(
              "Unable to process CSV using Gemini."
            );
            setStep('upload');
          }
        },

        error: () => {
          setError("Unable to read CSV file.");
          alert(
            "Unable to read CSV file."
          );
          setStep('upload');
        },
      });

      return;
    }

    // ---------- XLSX / XLS ----------
    const reader =
      new FileReader();

    reader.onload = async (event) => {
      try {
        const workbook =
          XLSX.read(
            event.target.result,
            {
              type: "array",
            }
          );

        const sheet =
          workbook.Sheets[
          workbook.SheetNames[0]
          ];

        const rows =
          XLSX.utils.sheet_to_json(
            sheet
          );

        const imported =
          await extractExcelWithGemini(
            rows,
            isAdd
          );

        if (!imported || imported.length === 0) {
          setError("Could not read any items from Excel file. Please try again.");
          alert("Could not read any items from Excel file. Please try again.");
          setStep('upload');
          return;
        }

        setItems(assignStableItemIds(imported));
        setStep(3);

      } catch (err) {
        console.error(err);
        setError("Unable to process Excel file.");
        alert(
          "Unable to process Excel file."
        );
        setStep('upload');
      }
    };

    reader.readAsArrayBuffer(file);
  };

  const handleConfirm = async () => {
    if (!currentProjectId || isSubmitting) return;
    setIsSubmitting(true);
    setStep(5);
    let rpcStarted = false;
    let rpcDefinitelyRejected = false;
    let rpcSucceeded = false;
    let completionStatusSaved = true;
    let retryingCommittedAttempt = false;
    let activeAttempt = null;

    try {
      if (!/^[0-9a-f]{64}$/i.test(billSourceHash || '')) throw new Error('The bill file hash is missing. Re-upload the file before processing.');
      for (const [index, item] of items.entries()) {
        const row = index + 1;
        const name = String(item.name ?? '').trim();
        const unit = String(item.unit ?? '').trim();
        const qtyText = String(item.qty ?? '').trim();
        const qtyPattern = /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
        const qty = Number(qtyText);
        if (!name) throw new Error(`Row ${row}: enter a product name or delete the blank row.`);
        if (!qtyPattern.test(qtyText) || !Number.isFinite(qty) || qty <= 0) {
          throw new Error(`Row ${row} (“${name}”): enter a finite quantity greater than zero.`);
        }
        if (!unit) throw new Error(`Row ${row} (“${name}”): enter a unit.`);
      }
      if (!items.length) throw new Error('Add and complete at least one bill row before processing.');

      const operation = isAdd ? 'inward' : 'outward';
      const inputSignature = billRowsSignature(items);
      const activeMatchReview = pendingMatchReview?.projectId === currentProjectId
        && pendingMatchReview.rowSignature === inputSignature
        ? pendingMatchReview
        : null;
      if (pendingMatchReview && !activeMatchReview) {
        setPendingMatchReview(null);
        setMatchSelections({});
      }
      const currentSelections = activeMatchReview ? matchSelections : {};
      const selections = Object.fromEntries(
        Object.entries(currentSelections).filter(([, id]) => id).sort(([a], [b]) => a.localeCompare(b))
      );
      const isSameSavedAttempt = retryAttempt
        && retryAttempt.projectId === currentProjectId
        && retryAttempt.operation === operation
        && retryAttempt.sourceHash === billSourceHash
        && retryAttempt.inputSignature === inputSignature
        && JSON.stringify(selections) === JSON.stringify(retryAttempt.confirmedSelections || {});
      retryingCommittedAttempt = Boolean(completionSaveError && isSameSavedAttempt);

      let resolvedProductIds;
      let payloadItems;
      if (activeMatchReview) {
        const unresolved = activeMatchReview.reviewItems.find((row) => !currentSelections[row.itemId]);
        if (unresolved) throw new Error(`Choose a product for “${unresolved.billName}” or cancel processing.`);
        resolvedProductIds = new Map(activeMatchReview.resolvedProductIds);
        activeMatchReview.reviewItems.forEach((row) => resolvedProductIds.set(row.itemId, currentSelections[row.itemId]));
      }

      if (isSameSavedAttempt) {
        payloadItems = retryAttempt.rpcItems;
      } else {
        if (!activeMatchReview) {
          const [productsResult, aliasesResult] = await Promise.all([
            supabase.from('products').select('id, name').eq('project_id', currentProjectId),
            supabase.from('product_aliases').select('product_id, alias').eq('project_id', currentProjectId)
          ]);
          if (productsResult.error) throw productsResult.error;
          if (aliasesResult.error) throw aliasesResult.error;
          const products = productsResult.data || [];
          const aliasesByName = new Map();
          for (const row of aliasesResult.data || []) {
            const key = normalizeProductLabel(row.alias);
            if (!aliasesByName.has(key)) aliasesByName.set(key, new Map());
            aliasesByName.get(key).set(row.product_id, row.alias);
          }
          resolvedProductIds = new Map();
          const reviewItems = [];
          const unmatchedOutward = [];

          for (const item of items) {
            const name = item.name.trim();
            const normalized = normalizeProductLabel(name);
            const currentMatches = products.filter((p) => normalizeProductLabel(p.name) === normalized);
            const aliasMatches = aliasesByName.get(normalized) || new Map();
            const candidateIds = new Set([...currentMatches.map((p) => p.id), ...aliasMatches.keys()]);
            const candidates = products.filter((p) => candidateIds.has(p.id));
            if (candidates.length !== candidateIds.size) throw new Error(`A matching product for “${name}” could not be read in this project.`);

            if (currentMatches.length === 1 && candidates.length === 1) {
              resolvedProductIds.set(item.id, currentMatches[0].id);
            } else if (candidates.length) {
              reviewItems.push({
                itemId: item.id,
                billName: name,
                candidates: candidates.map((product) => ({
                  productId: product.id,
                  productName: product.name,
                  matchedBy: currentMatches.some((match) => match.id === product.id) ? 'current product name' : 'alias',
                  alias: currentMatches.some((match) => match.id === product.id) ? null : aliasMatches.get(product.id)
                }))
              });
            } else {
              resolvedProductIds.set(item.id, null);
              if (!isAdd) unmatchedOutward.push(name);
            }
          }
          if (unmatchedOutward.length) {
            throw new Error(`Cannot deduct: ${unmatchedOutward.map((name) => `“${name}”`).join(', ')} not found in this project's inventory. No bill changes were made.`);
          }
          if (reviewItems.length) {
            setPendingMatchReview({ projectId: currentProjectId, rowSignature: inputSignature, products, aliasesByName, resolvedProductIds, reviewItems });
            const canRestoreChoices = retryAttempt?.sourceHash === billSourceHash
              && retryAttempt?.inputSignature === inputSignature;
            setMatchSelections(canRestoreChoices ? retryAttempt.confirmedSelections || {} : {});
            setIsSubmitting(false);
            setStep(3);
            return;
          }
        }

        payloadItems = items.map((item) => ({
          product_id: resolvedProductIds.get(item.id) || null,
          name: item.name.trim(),
          unit: String(item.unit).trim(),
          qty: String(item.qty).trim(),
          price: String(item.price ?? '')
        }));
        if (!isAdd && payloadItems.some((item) => !item.product_id)) throw new Error('Every outward bill row must match an existing product.');
      }

      const requestSignature = billAttemptSignature(currentProjectId, operation, billSourceHash, billImagePath, payloadItems, inputSignature);
      const previousAttempt = isSameSavedAttempt
        ? retryAttempt
        : findBillRequestAttempt(currentProjectId, operation, billSourceHash, requestSignature);
      activeAttempt = {
        version: 1,
        projectId: currentProjectId,
        operation,
        sourceHash: billSourceHash,
        inputSignature,
        requestSignature,
        idempotencyKey: previousAttempt?.idempotencyKey || crypto.randomUUID(),
        rpcItems: payloadItems,
        rows: items,
        billImagePath,
        billFileType,
        matchReview: serializeMatchReview(activeMatchReview),
        confirmedSelections: selections,
        status: 'pending',
        createdAt: previousAttempt?.createdAt || Date.now()
      };
      try {
        // Persist pending state on both first submissions and retries. Existing
        // attempts retain their original key and exact confirmed RPC payload.
        saveBillAttempt(activeAttempt);
      } catch (storageError) {
        throw Object.assign(new Error('Vyavastha could not save a safe retry record in this browser. No new RPC request was sent.'), {
          code: 'ATTEMPT_STORAGE_FAILED',
          cause: storageError
        });
      }
      setRetryAttempt(activeAttempt);

      rpcStarted = true;
      const { data, error: rpcError } = await supabase.rpc('process_stock_bill', {
        p_project_id: currentProjectId,
        p_operation: operation,
        p_items: payloadItems,
        p_bill_image_url: billImagePath,
        p_idempotency_key: activeAttempt.idempotencyKey,
        p_source_hash: billSourceHash
      });
      if (rpcError) {
        rpcDefinitelyRejected = isDefiniteRpcRejection(rpcError);
        throw rpcError;
      }

      rpcSucceeded = true;
      activeAttempt = { ...activeAttempt, status: 'completed', result: data };
      try {
        saveBillAttempt(activeAttempt);
        setRetryAttempt(activeAttempt);
        setCompletionSaveError(null);
      } catch (completionError) {
        // The database is already committed. Keep the in-memory and persisted
        // pending attempt so a retry reuses this key and exact payload.
        activeAttempt = { ...activeAttempt, status: 'pending' };
        completionStatusSaved = false;
        setRetryAttempt(activeAttempt);
        setCompletionSaveError('Database processing succeeded, but this browser could not save the completion status. Retry this exact request safely to confirm the saved result.');
        setIsSubmitting(false);
        console.error('Bill committed, but local completion status could not be saved:', completionError);
      }
      await Promise.all((data?.email_candidates || []).map((candidate) =>
        notifyLowStockEmail(candidate.product_id, currentProjectId, candidate.current_qty, candidate.threshold)
      ));
      if (completionStatusSaved) {
        setPendingMatchReview(null);
        setMatchSelections({});
      }
      setIsSubmitting(false);
      setStep(4);
      if (completionStatusSaved) setTimeout(() => navigate('/dashboard'), 3000);
    } catch (err) {
      console.error('Atomic bill processing failed:', err);
      if (rpcSucceeded) {
        setCompletionSaveError('Database processing succeeded. The browser could not finish saving local status; retry this exact request to retrieve the original result safely.');
        setIsSubmitting(false);
        setStep(4);
        return;
      }
      if (retryingCommittedAttempt) {
        setCompletionSaveError('Database processing already succeeded. This retry could not confirm or save its local status; retry the exact request again when available.');
        setIsSubmitting(false);
        setStep(4);
        return;
      }
      if (rpcDefinitelyRejected && activeAttempt) {
        try {
          activeAttempt = { ...activeAttempt, status: 'rejected' };
          saveBillAttempt(activeAttempt);
          setRetryAttempt(activeAttempt);
        } catch (storageError) {
          console.error('Could not update local bill retry status:', storageError);
        }
      }

      const message = (err?.message || '').toLowerCase();
      const userMessage = rpcStarted && !rpcDefinitelyRejected && !rpcSucceeded
        ? err?.code === '42883'
          ? 'Bill processing is not available yet. The process_stock_bill migration must be applied. The saved retry remains pending with its original key.'
          : 'Vyavastha could not confirm the RPC result. The attempt remains pending; retry the same request to let database idempotency check whether it already completed.'
        : err?.code === 'ATTEMPT_STORAGE_FAILED'
          ? err.message
          : err?.code === '42P01' || (message.includes('product_aliases') && message.includes('does not exist'))
            ? 'Product aliases are unavailable. Ask an administrator to apply the product alias migration.'
            : message.includes('permission') || err?.code === '42501'
              ? "You don't have permission to process bills for this project."
              : message.includes('unit')
                ? 'The bill unit does not match the product unit, or a new product is missing its unit. No bill changes were committed.'
                : message.includes('insufficient stock')
                  ? 'There is not enough stock for one or more items. No bill changes were committed.'
                  : message.includes('already processed')
                    ? 'This bill file was already processed. No new stock changes were applied.'
                    : message.includes('alias')
                      ? 'A product name conflicts with an existing alias in this project. No bill changes were committed.'
                      : message.includes('duplicate') || message.includes('already exists')
                        ? 'A product with this name already exists in this project. No bill changes were committed.'
                        : rpcDefinitelyRejected
                          ? 'The database rejected this bill request and rolled back its transaction. Review the validation message and try again.'
                          : rpcStarted
                          ? 'Vyavastha could not confirm the RPC result. The attempt remains pending; retry the same request to check its result safely.'
                          : err?.message || 'The bill could not be prepared. No bill changes were made.';
      alert(userMessage);
      setIsSubmitting(false);
      setStep(3);
    }
  };

  const updateItem = (
    id,
    field,
    value
  ) => {
    setPendingMatchReview(null);
    setMatchSelections({});
    setItems(
      items.map(
        item =>
          item.id === id
            ? {
              ...item,
              [field]:
                value
            }
            : item
      )
    );
  };

  const deleteItem = (id) => {
    setPendingMatchReview(null);
    setMatchSelections({});
    setItems(
      items.filter(
        item =>
          item.id !== id
      )
    );
  };

  const addItem = () => {
    setPendingMatchReview(null);
    setMatchSelections({});
    setItems([
      ...items,
      {
        id: createItemId(),
        name: '',
        qty: 0,
        unit: 'pcs'
      }
    ]);
  };

  if (step === 1 || step === 'upload') {
    return (
      <div className="max-w-4xl mx-auto space-y-8 font-sans">
        
        {/* Centered Heading */}
        <div className="text-center max-w-xl mx-auto mt-4">
          <h1 className="text-3xl font-extrabold text-slate-900 font-heading tracking-tight">{title}</h1>
          <p className="text-slate-500 text-sm mt-2">
            Our AI-powered engine will automatically extract item names, quantities, and prices from your scanned documents to update your inventory in seconds.
          </p>
        </div>

        {error && (
          <div className="card p-4 bg-red-50/90 border border-red-200 text-red-700 flex items-center justify-between gap-3 text-xs font-semibold rounded-xl">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-500 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="text-red-400 hover:text-red-600 text-xs font-bold cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Upload Container Box matching Screenshot 3 */}
        <div className="card p-10 bg-white border border-slate-200/80 shadow-md">
          <label className="border-dashed border-2 border-slate-200 hover:border-blue-500/50 bg-slate-50/50 hover:bg-slate-50 rounded-2xl p-10 text-center transition-all cursor-pointer group flex flex-col items-center justify-center min-h-[280px]">
            <input
              id="billUpload"
              type="file"
              className="hidden"
              accept="image/*,.pdf"
              disabled={isSubmitting || step === 2}
              onChange={handleFileUpload}
            />

            <input
              id="excelUpload"
              type="file"
              className="hidden"
              accept=".xlsx,.xls,.csv"
              disabled={isSubmitting || step === 2}
              onChange={handleExcelUpload}
            />

            <div className="w-14 h-14 bg-blue-600 rounded-full flex items-center justify-center mb-5 group-hover:scale-105 transition-transform shadow-md shadow-blue-500/10">
              <UploadCloud className="w-6 h-6 text-white" />
            </div>

            <h3 className="text-base font-bold text-slate-800 font-heading mb-1">Drop bill image here or click to upload</h3>
            <p className="text-slate-400 text-xs mb-6">Supported formats: JPG, PNG, PDF • Max upload size 3MB</p>

            <div className="flex flex-wrap justify-center gap-3">
              <label
                htmlFor="billUpload"
                className="btn-primary cursor-pointer inline-flex items-center justify-center gap-2 text-xs py-2 px-5"
              >
                <FileText className="w-4 h-4" />
                Scan Bill
              </label>

              <label
                htmlFor="excelUpload"
                className="btn-secondary cursor-pointer inline-flex items-center justify-center gap-2 text-xs py-2 px-5"
              >
                📊 Import Excel
              </label>
            </div>
          </label>
        </div>

        {/* Tip Cards Grid matching Screenshot 3 footer */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          
          {/* Tip 1 */}
          <div className="card p-5 bg-white flex gap-4 items-start border border-slate-200/60">
            <div className="w-9 h-9 rounded-lg bg-blue-50 flex items-center justify-center shrink-0">
              <Lightbulb className="w-4 h-4 text-blue-600" />
            </div>
            <div>
              <h4 className="text-xs font-bold text-slate-800">Good Lighting</h4>
              <p className="text-[10px] text-slate-400 leading-normal mt-1">Ensure the bill is well-lit for accurate AI character recognition.</p>
            </div>
          </div>

          {/* Tip 2 */}
          <div className="card p-5 bg-white flex gap-4 items-start border border-slate-200/60">
            <div className="w-9 h-9 rounded-lg bg-blue-50 flex items-center justify-center shrink-0">
              <Ruler className="w-4 h-4 text-blue-600" />
            </div>
            <div>
              <h4 className="text-xs font-bold text-slate-800">Align Straight</h4>
              <p className="text-[10px] text-slate-400 leading-normal mt-1">Place the document flat to avoid skewed text extraction.</p>
            </div>
          </div>

          {/* Tip 3 */}
          <div className="card p-5 bg-white flex gap-4 items-start border border-slate-200/60">
            <div className="w-9 h-9 rounded-lg bg-amber-50 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-amber-600" />
            </div>
            <div>
              <h4 className="text-xs font-bold text-slate-800">Manual Review</h4>
              <p className="text-[10px] text-slate-400 leading-normal mt-1">You can always edit detected fields before finalizing.</p>
            </div>
          </div>
        </div>

        {/* Center Footer copyright */}
        <div className="text-center py-6 border-t border-slate-100 mt-8">
          <p className="text-[10px] text-slate-400">© 2026 Vyavastha AI Logistics • Powered by NeuralCloud™ Extraction</p>
        </div>
      </div>
    );
  }

  if (step === 2 || step === 5) {
    return (
      <div className="max-w-md mx-auto flex flex-col items-center justify-center min-h-[450px] text-center font-sans">
        <div className="w-16 h-16 bg-blue-50 rounded-full flex items-center justify-center mb-6 shadow-sm border border-blue-100/30">
          <Loader2 className="w-8 h-8 text-blue-600 animate-spin" />
        </div>
        <h2 className="text-xl font-bold text-slate-800 font-heading">{step === 2 ? 'Gemini is reading your bill...' : 'Updating Database...'}</h2>
        <p className="text-slate-400 text-xs mt-2 max-w-[280px]">
          {step === 2 ? 'Extracting items, prices and quantities automatically with advanced AI' : 'Saving item counts and configurations to the cloud'}
        </p>
      </div>
    );
  }

  if (step === 3) {
    return (
      <div className="max-w-6xl mx-auto space-y-6 font-sans">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 font-heading tracking-tight">{confirmTitle}</h1>
            <p className="text-slate-400 text-xs mt-0.5">Please review the extracted items, quantities, and units before submitting</p>
          </div>
          <button 
            onClick={addItem} 
            className="px-3.5 py-1.5 text-xs font-bold bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-lg flex items-center gap-1.5 transition-all cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> Add Row
          </button>
        </div>

        {pendingMatchReview && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="product-match-review-title"
              className="w-full max-w-3xl rounded-2xl bg-white shadow-2xl"
            >
              <div className="border-b border-slate-100 p-5">
                <h2 id="product-match-review-title" className="text-lg font-bold text-slate-900">
                  Confirm product matches
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  Review every suggested match. No products, stock, transactions, or alerts are changed until you continue.
                </p>
              </div>

              <div className="max-h-[60vh] space-y-4 overflow-y-auto p-5">
                {pendingMatchReview.reviewItems.map((reviewItem) => {
                  const aliasMatches = pendingMatchReview.aliasesByName.get(
                    normalizeProductLabel(reviewItem.billName)
                  ) || new Map();
                  const currentMatches = pendingMatchReview.products.filter((product) =>
                    normalizeProductLabel(product.name) === normalizeProductLabel(reviewItem.billName)
                  );
                  return (
                    <div key={reviewItem.itemId} className="rounded-xl border border-slate-200 p-4">
                      <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">Detected bill name</p>
                      <p className="mt-0.5 text-sm font-bold text-slate-900">{reviewItem.billName}</p>

                      <div className="mt-3 space-y-2">
                        {reviewItem.candidates.map((candidate) => (
                          <div key={`${reviewItem.itemId}-${candidate.productId}`} className="rounded-lg bg-blue-50 p-3">
                            <p className="text-xs font-semibold text-blue-950">{candidate.productName}</p>
                            <p className="mt-0.5 text-[11px] text-blue-800">
                              Matched by {candidate.matchedBy === 'alias'
                                ? <>alias <strong>“{candidate.alias}”</strong></>
                                : candidate.matchedBy}
                            </p>
                          </div>
                        ))}
                      </div>

                      <label className="mt-4 block text-xs font-semibold text-slate-700" htmlFor={`match-${reviewItem.itemId}`}>
                        Choose the product to use
                      </label>
                      <select
                        id={`match-${reviewItem.itemId}`}
                        value={matchSelections[reviewItem.itemId] || ''}
                        onChange={(event) => setMatchSelections((current) => ({
                          ...current,
                          [reviewItem.itemId]: event.target.value
                        }))}
                        className="input-field mt-1 w-full text-sm"
                      >
                        <option value="">Select a product…</option>
                        {pendingMatchReview.products.map((product) => {
                          const alias = aliasMatches.get(product.id);
                          const isCurrentName = currentMatches.some((match) => match.id === product.id);
                          const reason = isCurrentName
                            ? 'current product name'
                            : alias
                              ? `alias “${alias}”`
                              : 'another existing product';
                          return (
                            <option key={product.id} value={product.id}>
                              {product.name} — {reason}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-col-reverse justify-end gap-2 border-t border-slate-100 p-5 sm:flex-row">
                <button
                  type="button"
                  onClick={() => {
                    setPendingMatchReview(null);
                    setMatchSelections({});
                    setIsSubmitting(false);
                  }}
                  className="rounded-lg bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                >Cancel processing</button>
                <button
                  type="button"
                  disabled={!pendingMatchReview.reviewItems.every((reviewItem) => matchSelections[reviewItem.itemId]) || isSubmitting}
                  onClick={handleConfirm}
                  className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >Confirm matches and continue</button>
              </div>
            </section>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left extracted items form */}
          <div className="lg:col-span-2 space-y-4">
            <div className="card overflow-hidden">
              <div className="p-4 border-b border-slate-200/80 flex justify-between items-center bg-slate-50">
                <div className="flex items-center gap-3">
                  <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider">Extracted Items Review</h3>
                  <span className="text-[10px] font-bold text-slate-400">{items.length} items detected</span>
                </div>
                {items.length > 0 && (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setPendingMatchReview(null);
                        setMatchSelections({});
                        setItems(items.map(i => ({ ...i, price: '' })));
                      }}
                      className="text-[10px] font-semibold text-slate-500 hover:text-red-600 hover:underline cursor-pointer"
                      title="Clear price column for all items"
                    >
                      Clear Prices
                    </button>
                  </div>
                )}
              </div>

              {items.length > 0 && (
                <div className="px-4 py-2 bg-slate-100/60 border-b border-slate-200/60 flex items-center gap-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  <div className="flex-1">Item Name</div>
                  <div className="w-24 text-center">Qty</div>
                  <div className="w-28 text-center">Unit (UOM)</div>
                  <div className="w-24 text-center">Price (₹)</div>
                  <div className="w-8"></div>
                </div>
              )}

              <div className="p-4 max-h-[50vh] overflow-y-auto divide-y divide-slate-100">
                {items.length === 0 ? (
                  <p className="text-slate-400 text-xs text-center py-8">No items in the list. Click "Add Row" to append an item.</p>
                ) : (
                  items.map((item) => (
                    <div key={item.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                      <div className="flex-1">
                        <input
                          type="text"
                          value={item.name}
                          onChange={(e) => updateItem(item.id, 'name', e.target.value)}
                          className="input-field py-1.5 text-xs placeholder-slate-400"
                          placeholder="Item Name"
                        />
                      </div>
                      <div className="w-24">
                        <input
                          type="number"
                          step="any"
                          value={item.qty ?? ''}
                          onChange={(e) => updateItem(item.id, 'qty', e.target.value)}
                          className={`input-field py-1.5 text-xs placeholder-slate-400 text-center ${item.isAmbiguous ? 'border-amber-500 bg-amber-50/40 text-amber-900 font-bold focus:ring-amber-500' : ''}`}
                          placeholder="Qty"
                        />
                        {item.isAmbiguous && (
                          <span className="flex items-center justify-center gap-0.5 text-[9px] font-bold text-amber-700 mt-0.5" title={item.warningMessage || "Ambiguous quantity headers detected on bill. Please verify."}>
                            <AlertTriangle className="w-2.5 h-2.5 text-amber-600 shrink-0" /> Verify Qty
                          </span>
                        )}
                        {!isAdd && item.requestedQty !== null && item.issuedQty !== null && item.requestedQty !== item.issuedQty && !item.isAmbiguous && (
                          <span className="block text-[8px] font-semibold text-slate-400 mt-0.5 text-center" title={`Requested: ${item.requestedQty}, Issued: ${item.issuedQty}`}>
                            Req:{item.requestedQty} → Iss:{item.issuedQty}
                          </span>
                        )}
                      </div>
                      <div className="w-28 relative">
                        <input
                          type="text"
                          list="unit-suggestions"
                          value={item.unit ?? ''}
                          onChange={(e) => updateItem(item.id, 'unit', e.target.value)}
                          className={`input-field py-1.5 text-xs placeholder-slate-400 text-center font-medium ${
                            !item.unit || item.unit.trim() === '' ? 'border-amber-400 bg-amber-50/50 text-amber-900 focus:ring-amber-500 font-bold' : ''
                          }`}
                          placeholder="Unit"
                          title="Unit of measurement"
                        />
                        {(!item.unit || item.unit.trim() === '') && (
                          <span className="flex items-center justify-center gap-0.5 text-[9px] font-bold text-amber-700 mt-0.5" title="Missing UOM - Please specify unit">
                            <AlertTriangle className="w-2.5 h-2.5 text-amber-600 shrink-0" /> Missing UOM
                          </span>
                        )}
                        <datalist id="unit-suggestions">
                          <option value="pcs" />
                          <option value="kg" />
                          <option value="g" />
                          <option value="ltr" />
                          <option value="ml" />
                          <option value="box" />
                          <option value="pack" />
                          <option value="bag" />
                          <option value="m" />
                          <option value="dozen" />
                        </datalist>
                      </div>
                      <div className="w-24">
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={item.price ?? ''}
                          onChange={(e) => updateItem(item.id, 'price', e.target.value === '' ? '' : Number(e.target.value))}
                          className="input-field py-1.5 text-xs placeholder-slate-400 text-center"
                          placeholder="Price"
                          title="Price per unit"
                        />
                      </div>
                      <button
                        onClick={() => deleteItem(item.id)}
                        className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer w-8 shrink-0"
                        title="Delete item row"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))
                )}
              </div>
              
              {/* Footer inside the card */}
              <div className="p-4 border-t border-slate-100 bg-slate-50 flex justify-end gap-3">
                <button 
                  onClick={() => { setPendingMatchReview(null); setMatchSelections({}); setBillImageUrl(null); setBillFileType(null); setStep(1); setIsSubmitting(false); }}
                  className="btn-secondary text-xs"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirm}
                  disabled={isSubmitting}
                  className="btn-primary text-xs bg-green-600 hover:bg-green-700 shadow-md shadow-green-500/10 flex items-center justify-center min-w-[120px]"
                >
                  {isSubmitting ? 'Saving...' : `Confirm & ${isAdd ? 'Add to Stock' : 'Deduct from Stock'}`}
                </button>
              </div>
            </div>
          </div>

          {/* Right bill preview panel */}
          <div className="card p-4 h-[520px] flex flex-col">
            <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider mb-3 border-b border-slate-100 pb-2">Bill Preview</h3>
            <div className="flex-1 bg-slate-50 border border-slate-200/80 rounded-xl flex items-center justify-center relative overflow-hidden">
              {billImageUrl ? (
                billFileType === 'pdf' ? (
                  <iframe src={billImageUrl} className="w-full h-full" title="Bill PDF preview" />
                ) : (
                  <img src={billImageUrl} alt="Uploaded bill" className="w-full h-full object-contain" />
                )
              ) : (
                <div className="text-center p-6">
                  <FileText className="w-12 h-12 text-slate-300 mx-auto mb-2" />
                  <p className="text-slate-400 text-xs">No preview available</p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Step 4: Success View
  return (
    <div className="max-w-md mx-auto text-center py-24 flex flex-col items-center font-sans">
      <div className="w-16 h-16 bg-green-50 rounded-full flex items-center justify-center mb-6 border border-green-200/40 shadow-sm">
        <CheckCircle2 className="w-8 h-8 text-green-600" />
      </div>
      <h2 className="text-2xl font-bold text-slate-900 font-heading">Stock {isAdd ? 'updated' : 'deducted'} successfully!</h2>
      {completionSaveError ? (
        <>
          <p className="mt-3 max-w-sm text-xs text-amber-700">{completionSaveError}</p>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={isSubmitting}
            className="btn-primary mt-5 text-xs disabled:opacity-50"
          >
            {isSubmitting ? 'Checking saved result…' : 'Retry exact request safely'}
          </button>
        </>
      ) : (
        <p className="text-slate-400 text-xs mt-2">Redirecting you back to the dashboard...</p>
      )}
    </div>
  );
}
