import EventEmitter from 'events';

/**
 * [WEB] Realtime SSE Service
 * Manages active Server-Sent Events (SSE) connections, broadcast events, and online user counts.
 * Exclusively consumed by Web Application for real-time multi-device approval events and online sessions.
 */
class RealtimeService extends EventEmitter {
    constructor() {
        super();
        this.sseClients = new Map(); // clientId -> { res, userId, role }
        this.onlineUserIds = new Set();
    }

    // Register SSE Client Connection (scoped to authenticated user or verified requestId)
    addClient(clientId, res, user = null, requestId = null) {
        const role = user?.role || null;
        const userId = user?.id || user?._id || null;

        this.sseClients.set(clientId, {
            res,
            userId: userId ? String(userId) : null,
            role,
            user,
            requestId: requestId ? String(requestId) : null
        });
        if (userId) {
            this.onlineUserIds.add(String(userId));
            this.broadcastOnlineUsers();
        }

        res.on('close', () => {
            this.removeClient(clientId);
        });
    }

    removeClient(clientId) {
        const client = this.sseClients.get(clientId);
        if (client && client.userId) {
            this.sseClients.delete(clientId);

            // Check if user has other open connections
            const stillConnected = Array.from(this.sseClients.values()).some(c => c.userId === client.userId);
            if (!stillConnected) {
                this.onlineUserIds.delete(client.userId);
                this.broadcastOnlineUsers();
            }
        } else {
            this.sseClients.delete(clientId);
        }
    }

    getOnlineUserIds() {
        return Array.from(this.onlineUserIds);
    }

    broadcastOnlineUsers() {
        const payload = {
            event: 'online_users_updated',
            data: { onlineUsers: this.getOnlineUserIds() }
        };
        const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
        // Only broadcast online user presence to authenticated Admin clients
        this.sseClients.forEach(({ res, userId, role }) => {
            if (!userId || role !== 'Admin') return;
            try {
                res.write(dataStr);
            } catch (e) {
                // Ignore write errors for closed sockets
            }
        });
    }

    // Send payload to all authenticated Clients
    broadcastAll(payload) {
        const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
        this.sseClients.forEach(({ res, userId }) => {
            if (!userId) return;
            try {
                res.write(dataStr);
            } catch (e) {
                // Ignore write errors for closed sockets
            }
        });
    }

    // Send payload to Admins
    notifyAdmins(event, data) {
        const payload = { event, data };
        const dataStr = `data: ${JSON.stringify(payload)}\n\n`;
        
        this.sseClients.forEach(({ res, role }) => {
            if (role === 'Admin' || role === 'ADMIN') {
                try {
                    res.write(dataStr);
                } catch (e) {}
            }
        });
    }

    // Send payload to specific user by ID
    notifyUser(userId, event, data) {
        const payload = { event, data };
        const dataStr = `data: ${JSON.stringify(payload)}\n\n`;

        this.sseClients.forEach(({ res, userId: clientUserId }) => {
            if (clientUserId && String(clientUserId) === String(userId)) {
                try {
                    res.write(dataStr);
                } catch (e) {}
            }
        });
    }

    // Send payload strictly to clients subscribed to that specific requestId (never leak tokens globally)
    notifyRequest(requestId, event, data) {
        const safeData = { ...data };
        // Never transmit JWT tokens over SSE; clients exchange pollSecret via checkLoginRequestStatus
        if (safeData.token) {
            delete safeData.token;
        }
        const payload = { event, data: safeData, requestId: String(requestId) };
        const dataStr = `data: ${JSON.stringify(payload)}\n\n`;

        this.sseClients.forEach(({ res, requestId: clientRequestId }) => {
            if (clientRequestId && clientRequestId === String(requestId)) {
                try {
                    res.write(dataStr);
                } catch (e) {}
            }
        });
    }
}

export const realtimeService = new RealtimeService();
