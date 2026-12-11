import mongoose from 'mongoose';
import crypto from 'crypto';

const loginRequestSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    userName: {
        type: String,
        required: true
    },
    userEmail: {
        type: String,
        required: true
    },
    parentUser: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
        index: true
    },
    status: {
        type: String,
        enum: ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CONSUMED'],
        default: 'PENDING',
        required: true
    },
    pollSecret: {
        type: String,
        default: () => crypto.randomBytes(24).toString('hex')
    },
    requestedAt: {
        type: Date,
        default: Date.now
    },
    approvedAt: {
        type: Date,
        default: null
    },
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    rejectionReason: {
        type: String,
        default: null
    },
    ipAddress: {
        type: String,
        default: ''
    },
    userAgent: {
        type: String,
        default: ''
    }
}, { timestamps: true });

loginRequestSchema.index({ user: 1, status: 1 });
loginRequestSchema.index({ status: 1, requestedAt: -1 });

export const LoginRequest = mongoose.model('LoginRequest', loginRequestSchema);
export default LoginRequest;
