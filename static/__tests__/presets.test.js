import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    collectPresetConfig,
    validatePresetConfig,
    applyPresetToForm,
    buildPresetConfigPayload,
    applyPresetConfiguration,
    loadWebhookPresets,
    saveCurrentConfigAsPreset,
    updateSelectedPreset,
    deletePresetById,
    applySelectedPreset,
} from '../services/presets.js';
import { ApiService } from '../services/ApiService.js';

vi.mock('../components/ConfirmDialog.js', () => ({
    confirm: vi.fn().mockResolvedValue(true),
}));

function _samplePresetConfig() {
    return {
        urls_ssl: {
            webhook_ssl_verify: false,
            webhook_sending_enabled: true,
            webhook_delivery_mode: 'form',
            webhook_fallback_on_415: false,
        },
        absence: {
            absence_pause_enabled: true,
            absence_pause_days: ['monday', 'wednesday'],
        },
        global_time_window: { start: '09:00', end: '17:30' },
        webhook_time_window: { start: '08:00', end: '20:00' },
    };
}

function _setupDom() {
    document.body.innerHTML = `
        <div class="card preset-card" data-target="webhookPresetsCard">
            <select id="webhookPresetSelect" data-target="webhookPresetSelect">
                <option value="">Aucun preset enregistré</option>
            </select>
            <button id="applyWebhookPresetBtn" data-target="applyWebhookPresetBtn" type="button"></button>
            <button id="updateWebhookPresetBtn" data-target="updateWebhookPresetBtn" type="button"></button>
            <button id="deleteWebhookPresetBtn" data-target="deleteWebhookPresetBtn" type="button"></button>
            <input id="webhookPresetName" data-target="webhookPresetName" type="text">
            <button id="saveWebhookPresetBtn" data-target="saveWebhookPresetBtn" type="button"></button>
            <div id="webhookPresetsMsg" data-target="webhookPresetsMsg" class="status-msg"></div>
        </div>
        <div class="collapsible-panel" data-panel="urls-ssl">
            <input id="webhookUrl" data-target="webhookUrl" type="text" value="https://hook.eu2.make.com/secret">
            <input id="sslVerifyToggle" data-target="sslVerifyToggle" type="checkbox">
            <input id="webhookSendingToggle" data-target="webhookSendingToggle" type="checkbox">
            <select id="webhookDeliveryMode" data-target="webhookDeliveryMode">
                <option value="json">json</option>
                <option value="form">form</option>
            </select>
            <input id="webhookFallbackOn415Toggle" data-target="webhookFallbackOn415Toggle" type="checkbox">
            <span id="urls-ssl-status" data-target="urls-ssl-status"></span>
            <span id="urls-ssl-indicator" data-target="urls-ssl-indicator"></span>
            <div id="urls-ssl-msg" data-target="urls-ssl-msg"></div>
        </div>
        <div class="collapsible-panel" data-panel="absence">
            <input id="absencePauseToggle" data-target="absencePauseToggle" type="checkbox">
            <div id="absencePauseDaysGroup" data-target="absencePauseDaysGroup">
                <input type="checkbox" name="absencePauseDay" value="monday">
                <input type="checkbox" name="absencePauseDay" value="tuesday">
                <input type="checkbox" name="absencePauseDay" value="wednesday">
            </div>
            <span id="absence-status" data-target="absence-status"></span>
            <span id="absence-indicator" data-target="absence-indicator"></span>
        </div>
        <div class="collapsible-panel" data-panel="time-window">
            <select id="webhooksTimeStart" data-target="webhooksTimeStart"><option value="">Sélectionner...</option></select>
            <select id="webhooksTimeEnd" data-target="webhooksTimeEnd"><option value="">Sélectionner...</option></select>
            <select id="globalWebhookTimeStart" data-target="globalWebhookTimeStart"><option value="">Sélectionner...</option></select>
            <select id="globalWebhookTimeEnd" data-target="globalWebhookTimeEnd"><option value="">Sélectionner...</option></select>
            <div id="timeWindowDisplay" data-target="timeWindowDisplay"></div>
            <div id="timeWindowMsg" data-target="timeWindowMsg"></div>
            <div id="globalWebhookTimeMsg" data-target="globalWebhookTimeMsg"></div>
            <span id="time-window-status" data-target="time-window-status"></span>
            <span id="time-window-indicator" data-target="time-window-indicator"></span>
        </div>
        <div class="collapsible-panel" data-panel="routing-rules">
            <button id="routing-rules-lock-btn" data-target="routing-rules-lock-btn">🔒</button>
            <input id="routingRuleName" data-target="routingRuleName" value="règle manuelle">
        </div>
    `;
    ['webhooksTimeStart', 'webhooksTimeEnd', 'globalWebhookTimeStart', 'globalWebhookTimeEnd'].forEach((id) => {
        const select = document.getElementById(id);
        ['09:00', '17:30', '08:00', '20:00'].forEach((value) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            select.appendChild(option);
        });
    });
}

describe('webhook presets', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        _setupDom();
    });

    it('collects scoped fields and excludes webhook URL and routing', () => {
        // Given
        document.getElementById('sslVerifyToggle').checked = true;
        document.getElementById('webhookSendingToggle').checked = true;
        document.getElementById('webhookDeliveryMode').value = 'form';
        document.getElementById('webhookFallbackOn415Toggle').checked = false;
        document.getElementById('absencePauseToggle').checked = true;
        document.querySelector('input[name="absencePauseDay"][value="monday"]').checked = true;
        document.querySelector('input[name="absencePauseDay"][value="wednesday"]').checked = true;
        document.getElementById('webhooksTimeStart').value = '09:00';
        document.getElementById('webhooksTimeEnd').value = '17:30';
        document.getElementById('globalWebhookTimeStart').value = '08:00';
        document.getElementById('globalWebhookTimeEnd').value = '20:00';

        // When
        const config = collectPresetConfig();

        // Then
        expect(config).toEqual({
            urls_ssl: {
                webhook_ssl_verify: true,
                webhook_sending_enabled: true,
                webhook_delivery_mode: 'form',
                webhook_fallback_on_415: false,
            },
            absence: {
                absence_pause_enabled: true,
                absence_pause_days: ['monday', 'wednesday'],
            },
            global_time_window: { start: '09:00', end: '17:30' },
            webhook_time_window: { start: '08:00', end: '20:00' },
        });
        expect(JSON.stringify(config)).not.toContain('webhook_url');
        expect(JSON.stringify(config)).not.toContain('hook.eu2.make.com');
        expect(JSON.stringify(config)).not.toContain('routing');
    });

    it('validates absence days, delivery mode and time windows', () => {
        // Given
        const valid = _samplePresetConfig();
        const missingDays = _samplePresetConfig();
        missingDays.absence = { absence_pause_enabled: true, absence_pause_days: [] };
        const incompleteWindow = _samplePresetConfig();
        incompleteWindow.global_time_window = { start: '09:00', end: '' };
        const invalidMode = _samplePresetConfig();
        invalidMode.urls_ssl.webhook_delivery_mode = 'xml';

        // When / Then
        expect(validatePresetConfig(valid).valid).toBe(true);
        expect(validatePresetConfig(missingDays).valid).toBe(false);
        expect(validatePresetConfig(incompleteWindow).valid).toBe(false);
        expect(validatePresetConfig(invalidMode).valid).toBe(false);
    });

    it('builds config payload without webhook_url', () => {
        // Given
        const config = _samplePresetConfig();

        // When
        const payload = buildPresetConfigPayload(config);

        // Then
        expect(payload).toEqual({
            webhook_ssl_verify: false,
            webhook_sending_enabled: true,
            webhook_delivery_mode: 'form',
            webhook_fallback_on_415: false,
            absence_pause_enabled: true,
            absence_pause_days: ['monday', 'wednesday'],
        });
        expect(Object.hasOwn(payload, 'webhook_url')).toBe(false);
    });

    it('saves all three configuration groups immediately', async () => {
        // Given
        const config = _samplePresetConfig();
        const post = vi.spyOn(ApiService, 'post').mockResolvedValue({ success: true });

        // When
        const result = await applyPresetConfiguration(config);

        // Then
        expect(result.failures).toEqual([]);
        expect(result.urlsAndAbsence).toBe(true);
        expect(result.globalWindow).toBe(true);
        expect(result.webhookWindow).toBe(true);
        expect(post).toHaveBeenNthCalledWith(
            1,
            '/api/webhooks/config',
            buildPresetConfigPayload(config)
        );
        expect(post).toHaveBeenNthCalledWith(2, '/api/set_webhook_time_window', {
            start: '09:00',
            end: '17:30',
        });
        expect(post).toHaveBeenNthCalledWith(3, '/api/webhooks/time-window', {
            start: '08:00',
            end: '20:00',
        });
    });

    it('reports partial failures and continues saving remaining groups', async () => {
        // Given
        const config = _samplePresetConfig();
        const post = vi
            .spyOn(ApiService, 'post')
            .mockResolvedValueOnce({ success: false, message: 'Erreur URLs' })
            .mockRejectedValueOnce(new Error('Réseau'))
            .mockResolvedValueOnce({ success: true });

        // When
        const result = await applyPresetConfiguration(config);

        // Then
        expect(result.urlsAndAbsence).toBe(false);
        expect(result.globalWindow).toBe(false);
        expect(result.webhookWindow).toBe(true);
        expect(result.failures).toHaveLength(2);
        expect(result.failures[0]).toContain('Erreur URLs');
        expect(post).toHaveBeenCalledTimes(3);
    });

    it('applies values to form fields without touching routing or webhook URL', () => {
        // Given
        const routingInput = document.getElementById('routingRuleName');
        const routingLock = document.getElementById('routing-rules-lock-btn');
        const webhookUrl = document.getElementById('webhookUrl');
        const beforeRoutingInput = routingInput.value;
        const beforeLockText = routingLock.textContent;
        const beforeUrl = webhookUrl.value;

        // When
        applyPresetToForm(_samplePresetConfig());

        // Then
        expect(document.getElementById('sslVerifyToggle').checked).toBe(false);
        expect(document.getElementById('webhookSendingToggle').checked).toBe(true);
        expect(document.getElementById('webhookDeliveryMode').value).toBe('form');
        expect(document.getElementById('webhookFallbackOn415Toggle').checked).toBe(false);
        expect(document.getElementById('absencePauseToggle').checked).toBe(true);
        expect(document.querySelector('input[name="absencePauseDay"][value="monday"]').checked).toBe(true);
        expect(document.querySelector('input[name="absencePauseDay"][value="tuesday"]').checked).toBe(false);
        expect(document.getElementById('webhooksTimeStart').value).toBe('09:00');
        expect(document.getElementById('webhooksTimeEnd').value).toBe('17:30');
        expect(document.getElementById('globalWebhookTimeStart').value).toBe('08:00');
        expect(document.getElementById('globalWebhookTimeEnd').value).toBe('20:00');
        expect(routingInput.value).toBe(beforeRoutingInput);
        expect(routingLock.textContent).toBe(beforeLockText);
        expect(webhookUrl.value).toBe(beforeUrl);
    });

    it('saves current configuration as a new preset and refreshes options', async () => {
        // Given
        document.getElementById('sslVerifyToggle').checked = true;
        document.getElementById('webhookSendingToggle').checked = true;
        document.getElementById('webhookDeliveryMode').value = 'json';
        document.getElementById('webhookFallbackOn415Toggle').checked = true;
        const savedPreset = {
            id: 'p1',
            name: 'Semaine',
            config: _samplePresetConfig(),
        };
        const post = vi.spyOn(ApiService, 'post').mockResolvedValue({
            success: true,
            preset: savedPreset,
            presets: [savedPreset],
        });

        // When
        const result = await saveCurrentConfigAsPreset('Semaine');

        // Then
        expect(result.success).toBe(true);
        expect(post).toHaveBeenCalledWith('/api/webhooks/presets', {
            name: 'Semaine',
            config: collectPresetConfig(),
        });
        const select = document.getElementById('webhookPresetSelect');
        expect(select.value).toBe('p1');
        expect(select.options[1].textContent).toBe('Semaine');
        expect(select.options[1].value).toBe('p1');
        expect(document.getElementById('applyWebhookPresetBtn').disabled).toBe(false);
    });

    it('updates and deletes a selected preset using server responses', async () => {
        // Given
        const preset = { id: 'p1', name: 'Semaine', config: _samplePresetConfig() };
        vi.spyOn(ApiService, 'get').mockResolvedValue({ success: true, presets: [preset] });
        await loadWebhookPresets('p1');
        const put = vi.spyOn(ApiService, 'put').mockResolvedValue({
            success: true,
            preset: { ...preset, name: 'Semaine' },
            presets: [preset],
        });
        const del = vi.spyOn(ApiService, 'delete').mockResolvedValue({
            success: true,
            presets: [],
        });

        // When
        const updateResult = await updateSelectedPreset();
        const deleteResult = await deletePresetById('p1');

        // Then
        expect(updateResult.success).toBe(true);
        expect(put).toHaveBeenCalledWith('/api/webhooks/presets/p1', {
            name: 'Semaine',
            config: collectPresetConfig(),
        });
        expect(deleteResult.success).toBe(true);
        expect(del).toHaveBeenCalledWith('/api/webhooks/presets/p1');
        expect(document.getElementById('webhookPresetSelect').options).toHaveLength(1);
    });

    it('applies selected preset end-to-end and reloads server state', async () => {
        // Given
        const preset = { id: 'p1', name: 'Semaine', config: _samplePresetConfig() };
        const get = vi.spyOn(ApiService, 'get').mockImplementation(async (url) => {
            if (url === '/api/webhooks/presets') {
                return { success: true, presets: [preset] };
            }
            if (url === '/api/get_webhook_time_window') {
                return { success: true, webhooks_time_start: '09:00', webhooks_time_end: '17:30' };
            }
            if (url === '/api/webhooks/time-window') {
                return { success: true, webhooks_time_start: '08:00', webhooks_time_end: '20:00' };
            }
            return {
                success: true,
                config: {
                    webhook_ssl_verify: false,
                    webhook_sending_enabled: true,
                    webhook_delivery_mode: 'form',
                    webhook_fallback_on_415: false,
                    absence_pause_enabled: true,
                    absence_pause_days: ['monday', 'wednesday'],
                },
            };
        });
        const post = vi.spyOn(ApiService, 'post').mockResolvedValue({ success: true });
        await loadWebhookPresets('p1');
        const routingInput = document.getElementById('routingRuleName');
        routingInput.value = 'règle intacte';

        // When
        const result = await applySelectedPreset();

        // Then
        expect(result.success).toBe(true);
        expect(post).toHaveBeenCalledTimes(3);
        expect(get).toHaveBeenCalledWith('/api/webhooks/config');
        expect(get).toHaveBeenCalledWith('/api/get_webhook_time_window');
        expect(get).toHaveBeenCalledWith('/api/webhooks/time-window');
        expect(document.getElementById('webhookDeliveryMode').value).toBe('form');
        expect(document.getElementById('webhooksTimeStart').value).toBe('09:00');
        expect(routingInput.value).toBe('règle intacte');
    });

    it('does not call API when saving invalid current configuration', async () => {
        // Given
        document.getElementById('absencePauseToggle').checked = true;
        const post = vi.spyOn(ApiService, 'post');

        // When
        const result = await saveCurrentConfigAsPreset('Semaine');

        // Then
        expect(result.success).toBe(false);
        expect(result.message).toContain('jour');
        expect(post).not.toHaveBeenCalled();
    });

    it('shows an error and clears options when preset loading fails', async () => {
        // Given
        vi.spyOn(ApiService, 'get').mockRejectedValue(new Error('Erreur réseau'));

        // When
        const ok = await loadWebhookPresets();

        // Then
        expect(ok).toBe(false);
        const select = document.getElementById('webhookPresetSelect');
        expect(select.options).toHaveLength(1);
        expect(document.getElementById('applyWebhookPresetBtn').disabled).toBe(true);
        expect(document.getElementById('webhookPresetsMsg').textContent).toContain('Erreur');
    });

    it('renders preset names as text without interpreting HTML', async () => {
        // Given
        vi.spyOn(ApiService, 'get').mockResolvedValue({
            success: true,
            presets: [{ id: 'x', name: '<img src=x onerror=alert(1)>', config: _samplePresetConfig() }],
        });

        // When
        await loadWebhookPresets();

        // Then
        const select = document.getElementById('webhookPresetSelect');
        expect(select.options[1].textContent).toBe('<img src=x onerror=alert(1)>');
        expect(select.querySelector('img')).toBeNull();
    });
});
