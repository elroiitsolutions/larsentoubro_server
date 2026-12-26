import { escapeRegex } from './security.util.js';

/**
 * Classifies factory paired-type tools (e.g., "Dirreck Pole_A" / "Dirreck Pole_B")
 * into normalized interchangeable Type A / Type B pool metadata without affecting
 * standard sequential Tool ID generation.
 */
const PART_SUFFIX_REGEX = /^(.+?)(?:[\s_-]+(?:type|part)[\s_-]*|[\s_-]+)([AB])$/i;
const PAREN_PART_SUFFIX_REGEX = /^(.+?)[\s_-]*\(\s*(?:(?:type|part)[\s_-]*)?([AB])\s*\)$/i;

/**
 * Extract normalized store ID string from a tool document or populated store ref.
 * @param {object} tool
 * @returns {string|null}
 */
export const extractToolStoreId = (tool) => {
    if (!tool) return null;
    const ref = tool.currentSite || tool.store;
    if (!ref) return null;
    if (typeof ref === 'object') {
        if (ref._id) return String(ref._id);
        if (ref.id) return String(ref.id);
    }
    return String(ref);
};

/**
 * Normalize a tool description base into a canonical assembly family key.
 * Example: "Dirreck Pole" / "Dirreck-Pole" -> "DIRRECK_POLE"
 * @param {string} baseDescription
 * @returns {string|null}
 */
export const normalizeAssemblyFamily = (baseDescription) => {
    if (!baseDescription || typeof baseDescription !== 'string') return null;
    const normalized = baseDescription
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    return normalized.length >= 2 ? normalized : null;
};

/**
 * Classify a tool description into { partType, partDisplay, assemblyFamily, baseDescription }.
 * Only matches explicit Type/Part A or B suffix patterns such as:
 * - "Dirreck Pole_A" / "Dirreck Pole_B"
 * - "Dirreck Pole-A" / "Dirreck Pole-B"
 * - "Dirreck Pole A" / "Dirreck Pole B"
 * - "Dirreck Pole Type A" / "Dirreck Pole (B)"
 *
 * @param {string} description
 * @returns {{ partType: 'A'|'B'|null, partDisplay: 'A Tool'|'B Tool'|null, assemblyFamily: string|null, baseDescription: string }}
 */
export const classifyToolPart = (description) => {
    if (!description || typeof description !== 'string') {
        return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
    }

    const trimmed = description.trim();
    if (!trimmed) {
        return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
    }

    const match = trimmed.match(PART_SUFFIX_REGEX) || trimmed.match(PAREN_PART_SUFFIX_REGEX);
    if (!match) {
        return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
    }

    const rawBase = match[1].replace(/[\s_-]+$/g, '').trim();
    const rawPart = match[2].toUpperCase();
    const assemblyFamily = normalizeAssemblyFamily(rawBase);

    if (!assemblyFamily || (rawPart !== 'A' && rawPart !== 'B')) {
        return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
    }

    return {
        partType: rawPart,
        partDisplay: `${rawPart} Tool`,
        assemblyFamily,
        baseDescription: rawBase
    };
};

/**
 * Returns the strictly opposite part type ('A' -> 'B', 'B' -> 'A', else null).
 * @param {'A'|'B'|null|undefined} partType
 * @returns {'A'|'B'|null}
 */
export const getOppositePartType = (partType) => {
    if (partType === 'A') return 'B';
    if (partType === 'B') return 'A';
    return null;
};

/**
 * Resolve effective classification for a tool doc (preferring description consistency,
 * falling back to persisted fields).
 * @param {object} tool
 * @returns {{ partType: 'A'|'B'|null, partDisplay: 'A Tool'|'B Tool'|null, assemblyFamily: string|null, baseDescription: string }}
 */
export const resolveToolPartInfo = (tool) => {
    if (!tool) {
        return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
    }

    const fromDesc = classifyToolPart(tool.description);
    if (fromDesc.partType && fromDesc.assemblyFamily) {
        return fromDesc;
    }

    if ((tool.partType === 'A' || tool.partType === 'B') && tool.assemblyFamily) {
        return {
            partType: tool.partType,
            partDisplay: `${tool.partType} Tool`,
            assemblyFamily: String(tool.assemblyFamily),
            baseDescription: ''
        };
    }

    return { partType: null, partDisplay: null, assemblyFamily: null, baseDescription: '' };
};

/**
 * Build a safe anchored regex for legacy tools in MongoDB whose description matches
 * the same assembly family and opposite part type.
 * @param {string} baseDescription
 * @param {'A'|'B'} targetType
 * @returns {RegExp|null}
 */
export const buildOppositePartDescriptionRegex = (baseDescription, targetType) => {
    if (!baseDescription || (targetType !== 'A' && targetType !== 'B')) return null;
    const tokens = baseDescription
        .trim()
        .split(/[^A-Za-z0-9]+/)
        .map((t) => t.trim())
        .filter(Boolean);

    if (tokens.length === 0) return null;

    const escapedBody = tokens.map((t) => escapeRegex(t)).join('[^A-Za-z0-9]+');
    return new RegExp(
        `^\\s*${escapedBody}(?:[\\s_-]*(?:type|part)?[\\s_-]*${targetType}|[\\s_-]*\\(\\s*(?:(?:type|part)[\\s_-]*)?${targetType}\\s*\\))\\s*$`,
        'i'
    );
};

/**
 * Strictly validates whether a candidate tool can match a scanned source tool.
 * Guarantees:
 * - Same store only
 * - Opposite partType only (A <-> B; never A <-> A or B <-> B)
 * - Same assembly family
 * - Never matches itself (_id or toolId)
 * - Never matches deleted or scrapped tools
 *
 * @param {object} sourceTool
 * @param {object} candidateTool
 * @returns {boolean}
 */
export const canPairToolParts = (sourceTool, candidateTool) => {
    if (!sourceTool || !candidateTool) return false;
    if (candidateTool.isDeleted === true || candidateTool.isScrapped === true) return false;

    if (sourceTool._id && candidateTool._id && String(sourceTool._id) === String(candidateTool._id)) {
        return false;
    }

    const srcCode = sourceTool.toolId ? String(sourceTool.toolId).trim().toUpperCase() : '';
    const candCode = candidateTool.toolId ? String(candidateTool.toolId).trim().toUpperCase() : '';
    if (srcCode && candCode && srcCode === candCode) {
        return false;
    }

    const srcStoreId = extractToolStoreId(sourceTool);
    const candStoreId = extractToolStoreId(candidateTool);
    if (!srcStoreId || !candStoreId || srcStoreId !== candStoreId) {
        return false;
    }

    const srcInfo = resolveToolPartInfo(sourceTool);
    const targetType = getOppositePartType(srcInfo.partType);
    if (!targetType || !srcInfo.assemblyFamily) {
        return false;
    }

    const candInfo = resolveToolPartInfo(candidateTool);
    return (
        candInfo.partType === targetType &&
        candInfo.assemblyFamily === srcInfo.assemblyFamily
    );
};

/**
 * Filters, strictly deduplicates, and deterministically sorts compatible opposite-type tools
 * for a scanned Type A / Type B tool within the same store.
 *
 * @param {object} sourceTool
 * @param {Array<object>} candidates
 * @returns {Array<object>}
 */
export const dedupeCompatiblePool = (sourceTool, candidates = []) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];

    const seenKeys = new Set();
    const matched = [];

    for (const candidate of candidates) {
        if (!canPairToolParts(sourceTool, candidate)) continue;

        const idKey = candidate._id ? `id:${String(candidate._id)}` : null;
        const codeKey = candidate.toolId
            ? `code:${String(candidate.toolId).trim().toUpperCase()}`
            : null;

        if ((idKey && seenKeys.has(idKey)) || (codeKey && seenKeys.has(codeKey))) {
            continue;
        }
        if (idKey) seenKeys.add(idKey);
        if (codeKey) seenKeys.add(codeKey);

        const candInfo = resolveToolPartInfo(candidate);
        matched.push({
            _id: candidate._id,
            toolId: candidate.toolId || candidate.toolCode || String(candidate._id),
            description: candidate.description || '',
            partType: candInfo.partType,
            partDisplay: candInfo.partDisplay,
            assemblyFamily: candInfo.assemblyFamily,
            status: candidate.status || 'Available',
            serialNumber: candidate.serialNumber ?? null
        });
    }

    matched.sort((a, b) => {
        const serialA = Number.isFinite(Number(a.serialNumber)) ? Number(a.serialNumber) : Number.MAX_SAFE_INTEGER;
        const serialB = Number.isFinite(Number(b.serialNumber)) ? Number(b.serialNumber) : Number.MAX_SAFE_INTEGER;
        if (serialA !== serialB) return serialA - serialB;
        return String(a.toolId).localeCompare(String(b.toolId));
    });

    return matched;
};
