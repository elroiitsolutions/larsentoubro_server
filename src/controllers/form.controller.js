import { FormDefinition } from '../models/formDefinition.model.js';
import { FormSubmission } from '../models/formSubmission.model.js';
import { z } from 'zod';

/**
 * [SHARED] Dynamic Form Controller
 * Consumed by both Web Application (form.service.ts) and Mobile App (formService.ts).
 */

/**
 * [SHARED] generateZodSchema - Utility to compile dynamic form field definitions into Zod validation schema
 */
const generateZodSchema = (fields) => {
  const schemaShape = {};

  fields.forEach(field => {
    let fieldSchema;
    
    switch (field.type) {
      case 'number':
        fieldSchema = z.number();
        break;
      case 'checkbox':
        fieldSchema = z.boolean().or(z.array(z.string()));
        break;
      default:
        fieldSchema = z.string();
    }

    if (field.validations && field.validations.length > 0) {
      let isRequired = false;
      field.validations.forEach(v => {
        if (v.type === 'required') {
          isRequired = true;
          fieldSchema = fieldSchema.min(1, { message: v.message || 'Required' });
        }
        const fieldTypeLower = String(field.type || '').toLowerCase();
        const isDateField = fieldTypeLower === 'date' || fieldTypeLower === 'calendar' || fieldTypeLower === 'calender';
        if (field.type !== 'number' && typeof fieldSchema.min === 'function') {
           if (v.type === 'minLength') fieldSchema = fieldSchema.min(v.value, { message: v.message });
           if (v.type === 'maxLength') fieldSchema = fieldSchema.max(v.value, { message: v.message });
           if (v.type === 'email' || field.type === 'email') fieldSchema = fieldSchema.regex(/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/i, { message: v.message || "Email address must contain '@' and '.'" });
           if (v.type === 'url') fieldSchema = fieldSchema.url({ message: v.message });
           if (v.type === 'regex' && typeof v.value === 'string' && v.value.length <= 200) {
             try {
               // Reject obvious nested-quantifier ReDoS patterns
               if (!/(\+|\*|\{[^}]*\})\s*\)[\s\S]*(\+|\*|\{[^}]*\})/.test(v.value)) {
                 fieldSchema = fieldSchema.regex(new RegExp(v.value), { message: v.message });
               }
             } catch {
               // Skip invalid regex definition safely
             }
           }
           // Alphanumeric support (never enforce on date or calendar fields)
           if (v.type === 'alphanumeric' && !isDateField && fieldTypeLower !== 'email' && fieldTypeLower !== 'url') {
             fieldSchema = fieldSchema.regex(/^[a-zA-Z0-9\s]*$/, { message: v.message || 'Must be alphanumeric' });
           }
        }
        if (field.type === 'number') {
           if (v.type === 'min') fieldSchema = fieldSchema.min(v.value, { message: v.message });
           if (v.type === 'max') fieldSchema = fieldSchema.max(v.value, { message: v.message });
        }
      });

      if (!isRequired) {
        fieldSchema = fieldSchema.optional();
      }
    } else {
      fieldSchema = fieldSchema.optional();
    }

    schemaShape[field.name] = fieldSchema;
  });

  return z.object(schemaShape);
};

const PERMANENT_FIELD_FORM_SLUGS = new Set([
  'user-admin-form',
  'subuser-form',
  'subcontractor-form',
  'scrap-dealer-form',
  'supplier-form',
  'guest-user-form',
]);

export const isPermanentRequiredField = (field, formSlug = '') => {
  const normalizedSlug = String(formSlug || '').toLowerCase().trim();
  if (normalizedSlug && !PERMANENT_FIELD_FORM_SLUGS.has(normalizedSlug)) {
    return false;
  }

  const name = String(field?.name || field?.id || '').toLowerCase().trim();
  const label = String(field?.label || '').toLowerCase().trim();

  const isName = (
    name === 'name' ||
    label === 'name' ||
    label.includes('vendor name') ||
    label.includes('firm name') ||
    label.includes('purchaser name') ||
    label.includes('subcontractor name') ||
    label.includes('company name') ||
    label.includes('full name') ||
    label.includes('supplier name') ||
    label === 'subcontractor / vendor name' ||
    label === 'scrap dealer / firm name' ||
    label === 'supplier / purchaser name'
  );

  const isPrimaryPhone = (
    name === 'contactphone' ||
    name === 'phone' ||
    name === 'phonenumber' ||
    name === 'mobile' ||
    name === 'mobilenumber' ||
    label.includes('primary phone') ||
    label.includes('mobile number') ||
    label === 'phone number' ||
    label.includes('primary phone number')
  ) && !name.includes('alternate') && !label.includes('alternate');

  return isName || isPrimaryPhone;
};

/**
 * [SHARED] createForm - Create or update a dynamic form definition schema
 */
export const createForm = async (req, res, next) => {
  try {
    const { name, slug, description, fields = [] } = req.body;
    let targetSlug = slug;
    if (targetSlug === 'create-user' || targetSlug === 'user-form') {
      targetSlug = 'user-admin-form';
    }
    if (targetSlug === 'vendor-form') {
      targetSlug = 'subcontractor-form';
    }
    
    // Ensure every field has a valid name, label, id, and sequential order
    const sanitizedFields = (fields || []).map((f, idx) => {
      const isPermanent = isPermanentRequiredField(f, targetSlug);
      const isReq = isPermanent || Boolean(f.required || (Array.isArray(f.validations) && f.validations.some(v => v.type === 'required')));
      let vals = f.validations ? [...f.validations] : [];
      if (isReq) {
        if (!vals.some(v => v.type === 'required')) {
          vals.push({ type: 'required', message: `${(f.label || f.name).trim()} is required` });
        }
      } else {
        vals = vals.filter(v => v.type !== 'required');
      }

      const fieldTypeLower = String(f.type || '').toLowerCase();
      const isDateField = fieldTypeLower === 'date' || fieldTypeLower === 'calendar' || fieldTypeLower === 'calender';
      if (isDateField) {
        vals = vals.filter(v => v.type !== 'alphanumeric');
      }

      const rawName = f.name && f.name.trim();
      const isAutoGenerated = !rawName || rawName.startsWith('field_');
      const derivedName = f.label ? f.label.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') : '';
      const fieldName = (!isAutoGenerated && rawName) || derivedName || rawName || `field_${idx}`;

      return {
        ...f,
        order: idx,
        name: fieldName,
        label: (f.label && f.label.trim()) || `Field ${idx + 1}`,
        required: isReq,
        validations: vals
      };
    });

    const form = await FormDefinition.findOneAndUpdate(
      { slug: targetSlug },
      {
        $set: {
          name,
          description,
          fields: sanitizedFields,
          isActive: true
        },
        $inc: { version: 1 }
      },
      { new: true, upsert: true, runValidators: true }
    );

    res.status(200).json({ success: true, data: form });
  } catch (error) {
    next(error);
  }
};

const seedDefaultForms = async () => {
  const userAdminForm = await FormDefinition.findOne({ slug: 'user-admin-form' });
  if (!userAdminForm) {
    await FormDefinition.create({
      name: 'User / Admin Form',
      slug: 'user-admin-form',
      description: 'Configure profile fields, RBAC role options, and validation rules for internal team member accounts.',
      isActive: true,
      fields: [
        { id: 'name', name: 'name', label: 'Full Name', type: 'text', placeholder: 'e.g. Rajesh Kumar', validations: [{ type: 'required', message: 'Full Name is required' }], order: 0 },
        { id: 'user_id', name: 'user_id', label: 'Employee / User ID', type: 'text', placeholder: 'e.g. EMP-10492', validations: [{ type: 'required', message: 'Employee ID is required' }], order: 1 },
        { id: 'email', name: 'email', label: 'Email Address', type: 'email', placeholder: 'e.g. rajesh.k@larsentoubro.com', validations: [{ type: 'required', message: 'Email is required' }, { type: 'email', message: 'Valid email required' }], order: 2 },
        { id: 'phonenumber', name: 'phonenumber', label: 'Phone Number', type: 'text', placeholder: 'e.g. +91 98765 43210', validations: [{ type: 'required', message: 'Phone number is required' }], order: 3 },
        { id: 'role', name: 'role', label: 'Account Role', type: 'select', options: [{ label: 'User', value: 'User' }, { label: 'Admin', value: 'Admin' }], validations: [{ type: 'required', message: 'Role is required' }], order: 4 },
        { id: 'status', name: 'status', label: 'Account Status', type: 'select', options: [{ label: 'Active', value: 'Active' }, { label: 'Inactive', value: 'Inactive' }], order: 5 }
      ]
    });
  } else {
    const hasPassword = userAdminForm.fields.some(f => f.name === 'password' || f.id === 'password');
    if (hasPassword) {
      userAdminForm.fields = userAdminForm.fields
        .filter(f => f.name !== 'password' && f.id !== 'password')
        .map((f, idx) => {
          const raw = f.toObject ? f.toObject() : f;
          return { ...raw, order: idx };
        });
      await userAdminForm.save();
    }
  }

  // Permanently remove legacy/duplicate forms (create-user, user-form, vendor-form)
  await FormDefinition.deleteMany({ slug: { $in: ['create-user', 'user-form', 'vendor-form'] } }).catch(() => {});

  let toolForm = await FormDefinition.findOne({ slug: 'tool-form' });
  const targetToolDesc = 'Configure dynamic fields, tool specifications, and validation rules for creating and editing tools.';
  const defaultToolFormFields = [
    { id: 'description', name: 'description', label: 'description', type: 'text', placeholder: 'e.g. Tirfor 3.2 Ton', validations: [{ type: 'required', message: 'Description is required' }], order: 0 },
    { id: 'makeYear', name: 'makeYear', label: 'make', type: 'text', placeholder: 'e.g. Yale 2024', order: 1 },
    { id: 'capacity', name: 'capacity', label: 'capacity', type: 'text', placeholder: 'e.g. 3.2 Ton', order: 2 },
    { id: 'safeWorkingLoad', name: 'safeWorkingLoad', label: 'safe_working_load', type: 'text', placeholder: 'e.g. 3.0 Ton', order: 3 },
    { id: 'purchaserName', name: 'purchaserName', label: 'purchaser_name', type: 'text', placeholder: 'e.g. L&T Procurement', order: 4 },
    { id: 'supplierCode', name: 'supplierCode', label: 'supplier_code', type: 'text', placeholder: 'e.g. SUP-001', order: 5 },
    { id: 'dateOfSupply', name: 'dateOfSupply', label: 'date_of_supply', type: 'date', order: 6 },
    {
      id: 'toolType',
      name: 'toolType',
      label: 'tool_type',
      type: 'select',
      options: [
        { label: 'TP', value: 'TP' },
        { label: 'NT', value: 'NT' }
      ],
      order: 7
    },
    { id: 'metalType', name: 'metalType', label: 'metal_type', type: 'text', placeholder: 'e.g. Alloy Steel', order: 8 },
    { id: 'toolVariant', name: 'toolVariant', label: 'tool_varient', type: 'text', placeholder: 'e.g. Manual / Hydraulic', order: 9 },
    { id: 'purchaserContact', name: 'purchaserContact', label: 'purchaser_contact', type: 'text', placeholder: 'e.g. Phone or Email', order: 10 },
    { id: 'jobCode', name: 'jobCode', label: 'job_code', type: 'text', placeholder: 'e.g. JOB-101', order: 11 },
    { id: 'jobDescription', name: 'jobDescription', label: 'job_description', type: 'text', placeholder: 'e.g. Lifting & Rigging', order: 12 },
    { id: 'currentSite', name: 'currentSite', label: 'current_site', type: 'text', placeholder: 'Assigned Store', order: 13 },
    {
      id: 'validation',
      name: 'validation',
      label: 'validation',
      type: 'select',
      options: [
        { label: '1 Year', value: '1 Year' },
        { label: '2 Years', value: '2 Years' },
        { label: '3 Years', value: '3 Years' }
      ],
      validations: [{ type: 'required', message: 'Validation period is required' }],
      order: 14
    },
    { id: 'toolId', name: 'toolId', label: 'tool id creation', type: 'text', placeholder: 'Auto-generated on save', order: 15 },
    { id: 'qrLink', name: 'qrLink', label: 'QR LINK', type: 'text', placeholder: 'Auto-generated on save', order: 16 },
    { id: 'toolCode', name: 'toolCode', label: 'ITEM CODE', type: 'text', placeholder: 'e.g. ITEM-001', order: 17 }
  ];

  if (!toolForm) {
    await FormDefinition.create({
      name: 'Add Tool Form',
      slug: 'tool-form',
      description: targetToolDesc,
      isActive: true,
      fields: defaultToolFormFields
    });
  } else {
    let toolModified = false;
    if (
      !toolForm.description ||
      toolForm.description === 'Dynamic schema for creating and editing tools.' ||
      toolForm.description === 'Configure customizable tool fields, dynamic validation periods (1 Year, 2 Years, 3 Years), and inspection options.'
    ) {
      toolForm.description = targetToolDesc;
      toolModified = true;
    }

    const legacyToolLabels = new Set([
      'Tool Name',
      'Brand & Year',
      'Load Capacity',
      'Max Safe Weight',
      'Purchased By',
      'Date Received',
      'Buyer Phone / Email',
      'Supplier ID',
      'Job Number',
      'Task / Purpose',
      'Operation Type',
      'Material',
      'Category',
      'Validation Period',
      'Tool Description',
      'Date of Supply',
      'Safety Validity',
      'Certificate Link',
      'General Notes',
      'Remarks / Notes',
      'Subcontractor Name',
      'Subcontractor ID',
      'Subcontractor Phone'
    ]);

    const legacyRemovedFieldNames = new Set([
      'validityPeriod',
      'certificateLink',
      'testCertificate',
      'remarks',
      'subcontractorName',
      'subcontractorCode',
      'subcontractorPhone',
      'subcontractorMobile',
      'serialNumber'
    ]);

    const needsCanonicalToolReset = toolForm.fields.some(f => {
      const lbl = (f.label || '').trim();
      const nm = (f.name || '').trim();
      return legacyToolLabels.has(lbl) || legacyRemovedFieldNames.has(nm);
    });

    if (needsCanonicalToolReset) {
      const existingByName = new Map(
        toolForm.fields.map(f => [String(f.name || '').trim().toLowerCase(), f])
      );

      toolForm.fields = defaultToolFormFields.map((defField, idx) => {
        const existing = existingByName.get(defField.name.toLowerCase());
        return {
          ...defField,
          validations:
            existing?.validations && existing.validations.length > 0
              ? existing.validations
              : defField.validations,
          options:
            existing?.options && existing.options.length > 0
              ? existing.options
              : defField.options,
          placeholder: existing?.placeholder || defField.placeholder,
          helperText: existing?.helperText || defField.helperText,
          order: idx
        };
      });
      toolModified = true;
    }

    let valField = toolForm.fields.find(f => f.name === 'validation' || f.id === 'validation');
    if (!valField) {
      toolForm.fields.push({
        id: 'validation',
        name: 'validation',
        label: 'validation',
        type: 'select',
        options: [
          { label: '1 Year', value: '1 Year' },
          { label: '2 Years', value: '2 Years' },
          { label: '3 Years', value: '3 Years' }
        ],
        validations: [{ type: 'required', message: 'Validation period is required' }],
        order: toolForm.fields.length
      });
      toolModified = true;
    } else if (!valField.options || valField.options.length === 0) {
      valField.options = [
        { label: '1 Year', value: '1 Year' },
        { label: '2 Years', value: '2 Years' },
        { label: '3 Years', value: '3 Years' }
      ];
      toolModified = true;
    }
    if (toolModified) {
      await toolForm.save();
    }
  }

  const guestUserForm = await FormDefinition.findOne({ slug: 'guest-user-form' });
  if (!guestUserForm) {
    await FormDefinition.create({
      name: 'Guest User Form',
      slug: 'guest-user-form',
      description: 'Configure customizable profile fields and validation rules for guest equipment scanner accounts.',
      isActive: true,
      fields: [
        { id: 'name', name: 'name', label: 'Full Name', type: 'text', placeholder: 'e.g. John Doe', validations: [{ type: 'required', message: 'Full Name is required' }], order: 0 },
        { id: 'phone', name: 'phone', label: 'Phone Number', type: 'text', placeholder: 'e.g. 9876543210', validations: [{ type: 'required', message: 'Phone number is required' }], order: 1 },
        { id: 'email', name: 'email', label: 'Email Address (Optional)', type: 'email', placeholder: 'e.g. guest@example.com', order: 2 },
        { id: 'organization', name: 'organization', label: 'Organization / Contractor', type: 'text', placeholder: 'e.g. Third Party Inspection Agency', order: 3 },
        { id: 'purpose', name: 'purpose', label: 'Purpose of Visit', type: 'textarea', placeholder: 'e.g. Site tool safety audit', order: 4 }
      ]
    });
  }

  const createStoreForm = await FormDefinition.findOne({ slug: 'create-store' });
  const targetStoreDesc = 'Configure store details, location information, and required fields for creating new stores.';
  if (!createStoreForm) {
    await FormDefinition.create({
      name: 'Create Store',
      slug: 'create-store',
      description: targetStoreDesc,
      isActive: true,
      fields: [
        { id: 'storeName', name: 'storeName', label: 'Store Name', type: 'text', placeholder: 'e.g. Main Yard Store', validations: [{ type: 'required', message: 'Store Name is required' }], order: 0 },
        { id: 'location', name: 'location', label: 'Location', type: 'text', placeholder: 'e.g. Chennai Site A', validations: [{ type: 'required', message: 'Location is required' }], order: 1 },
        { id: 'manager', name: 'manager', label: 'Manager Name', type: 'text', placeholder: 'e.g. John Doe', order: 2 }
      ]
    });
  } else if (!createStoreForm.description || createStoreForm.description === 'Form for creating a new store') {
    createStoreForm.description = targetStoreDesc;
    await createStoreForm.save();
  }

  const createProjectForm = await FormDefinition.findOne({ slug: 'create-project' });
  const targetProjectDesc = 'Configure project details, site information, and required fields for creating new projects.';
  if (!createProjectForm) {
    await FormDefinition.create({
      name: 'Create Project',
      slug: 'create-project',
      description: targetProjectDesc,
      isActive: true,
      fields: [
        { id: 'projectName', name: 'projectName', label: 'Project Name', type: 'text', placeholder: 'e.g. Metro Line 4 Construction', validations: [{ type: 'required', message: 'Project Name is required' }], order: 0 },
        { id: 'projectCode', name: 'projectCode', label: 'Project Code', type: 'text', placeholder: 'e.g. PRJ-001', order: 1 }
      ]
    });
  } else if (!createProjectForm.description || createProjectForm.description === 'Form for creating a new project') {
    createProjectForm.description = targetProjectDesc;
    await createProjectForm.save();
  }
};

/**
 * [SHARED] getForms - Fetch all active form definitions
 */
export const getForms = async (req, res, next) => {
  try {
    await seedDefaultForms().catch(err => console.error("Error seeding default forms:", err));
    // Permanently remove legacy/duplicate forms (create-user, user-form, vendor-form)
    await FormDefinition.deleteMany({ slug: { $in: ['create-user', 'user-form', 'vendor-form'] } }).catch(() => {});
    const forms = await FormDefinition.find({
      isActive: true,
      slug: { $nin: ['create-user', 'user-form', 'vendor-form'] }
    }).select('-fields');
    res.status(200).json({ success: true, data: forms });
  } catch (error) {
    next(error);
  }
};

/**
 * [SHARED] getFormBySlug - Fetch full schema and field definitions by form slug
 */
export const getFormBySlug = async (req, res, next) => {
  try {
    let { slug } = req.params;
    // Map legacy create-user or user-form to the unified user-admin-form
    if (slug === 'create-user' || slug === 'user-form') {
      slug = 'user-admin-form';
    }
    // Map legacy vendor-form to subcontractor-form
    if (slug === 'vendor-form') {
      slug = 'subcontractor-form';
    }
    await seedDefaultForms().catch(err => console.error("Error seeding default forms:", err));
    const form = await FormDefinition.findOne({ slug, isActive: true });
    
    if (!form) {
      return res.status(404).json({ success: false, message: 'Form not found' });
    }
    
    res.status(200).json({ success: true, data: form });
  } catch (error) {
    next(error);
  }
};

/**
 * [SHARED] submitForm - Validate submitted dynamic form data against schema and persist entry
 */
export const submitForm = async (req, res, next) => {
  try {
    const { slug } = req.params;
    const formData = req.body;

    const form = await FormDefinition.findOne({ slug, isActive: true });
    if (!form) {
      return res.status(404).json({ success: false, message: 'Form not found' });
    }

    const dynamicSchema = generateZodSchema(form.fields);
    const validationResult = dynamicSchema.safeParse(formData);

    if (!validationResult.success) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: validationResult.error.format()
      });
    }

    const submission = new FormSubmission({
      formId: form._id,
      data: validationResult.data,
      submittedBy: req.user?._id || undefined
    });

    await submission.save();
    res.status(201).json({ success: true, data: submission });
  } catch (error) {
    next(error);
  }
};
