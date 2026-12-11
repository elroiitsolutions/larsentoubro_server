import * as profileService from './profile.service.js';

/**
 * [WEB] Vendor Service
 * Business logic and database operations for Vendor / Subcontractor profiles.
 * Exclusively consumed by Web Application (client/src/services/vendor.service.ts).
 */

/**
 * [WEB] getVendors - Query vendor profiles with search, filter, and pagination
 */
export const getVendors = async (params = {}, user = null) => {
    const result = await profileService.getProfiles({
        ...params,
        profileType: 'Subcontractor'
    }, user);

    const mappedData = (result.data || []).map(p => ({
        _id: p._id.toString(),
        name: p.name,
        vendorCode: p.code,
        code: p.code,
        address: p.address || '',
        contactPerson: p.contactPerson || '',
        contactDesignation: p.contactDesignation || '',
        contactPhone: p.contactPhone || '',
        alternatePhone: p.alternatePhone || '',
        contactEmail: p.contactEmail || '',
        gstNumber: p.gstNumber || '',
        panNumber: p.panNumber || '',
        status: p.status || 'Active',
        projects: p.projects || [],
        stores: p.stores || [],
        allowedPages: ['/stores', '/tools'],
        metrics: p.metrics || { dcCount: 0, rcCount: 0, returnedCount: 0, missingCount: 0 }
    }));

    return {
        ...result,
        data: mappedData
    };
};

export const getVendorById = async (id, user = null) => {
    const profile = await profileService.getProfileById(id, user);
    return {
        ...profile,
        vendorCode: profile.code,
        allowedPages: ['/stores', '/tools']
    };
};

export const createVendor = async (data, user = null) => {
    const profilePayload = {
        ...data,
        profileType: 'Subcontractor',
        code: data.vendorCode || data.code
    };
    const created = await profileService.createProfile(profilePayload, user);
    return {
        ...created.toObject(),
        vendorCode: created.code
    };
};

export const updateVendor = async (id, data, user = null) => {
    const payload = { ...data };
    if (payload.vendorCode) {
        payload.code = payload.vendorCode;
    }
    const updated = await profileService.updateProfile(id, payload, user);
    return {
        ...updated.toObject(),
        vendorCode: updated.code
    };
};

export const deleteVendor = async (id, user = null) => {
    return await profileService.deleteProfile(id, user);
};

export const updateVendorMetrics = async (vendorId, deltas = {}, session = null) => {
    await profileService.updateProfileMetrics(vendorId, deltas, session);
};
