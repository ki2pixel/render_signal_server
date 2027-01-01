import { ApiService } from './ApiService.js';
import { WebhookService } from './WebhookService.js';
import { MessageHelper } from '../utils/MessageHelper.js';
import { DOMHelper } from '../utils/DOMHelper.js';
import { createListenerRegistry } from '../utils/listenerRegistry.js';
import { confirm as confirmDialog } from '../components/ConfirmDialog.js';
import {
    collectUrlsData,
    collectAbsenceData,
    updatePanelStatus,
    updatePanelIndicator,
} from './panels.js';
import {
    setSelectedOption,
    renderTimeWindowDisplay,
    loadTimeWindow,
    loadGlobalWebhookTimeWindow,
} from './config_io.js';

const PRESETS_ENDPOINT = '/api/webhooks/presets';
const _listeners = createListenerRegistry();

let _presets = [];
let _busy = false;

function _getSelectedPreset() {
    const select = DOMHelper.getElement('webhookPresetSelect');
    const selectedId = select?.value || '';
    if (!selectedId) return null;
    return _presets.find((preset) => String(preset.id) === selectedId) || null;
}

function _readTimeValue(identifier) {
    const value = DOMHelper.getElement(identifier)?.value || '';
    return String(value).trim();
}

/**
 * Collecte les champs des panneaux pris en charge.
 * L'URL webhook et le routage dynamique sont volontairement exclus.
 * @returns {object} Configuration du preset
 */
export function collectPresetConfig() {
    const urls = collectUrlsData();
    const absence = collectAbsenceData();
    return {
        urls_ssl: {
            webhook_ssl_verify: Boolean(urls.webhook_ssl_verify),
            webhook_sending_enabled: Boolean(urls.webhook_sending_enabled),
            webhook_delivery_mode: urls.webhook_delivery_mode || 'json',
            webhook_fallback_on_415: Boolean(urls.webhook_fallback_on_415),
        },
        absence: {
            absence_pause_enabled: Boolean(absence.absence_pause_enabled),
            absence_pause_days: Array.isArray(absence.absence_pause_days)
                ? [...absence.absence_pause_days]
                : [],
        },
        global_time_window: {
            start: _readTimeValue('webhooksTimeStart'),
            end: _readTimeValue('webhooksTimeEnd'),
        },
        webhook_time_window: {
            start: _readTimeValue('globalWebhookTimeStart'),
            end: _readTimeValue('globalWebhookTimeEnd'),
        },
    };
}

function _validateTimeWindow(window, label) {
    if (!window || typeof window !== 'object') {
        return `${label} invalide.`;
    }
    const start = String(window.start || '').trim();
    const end = String(window.end || '').trim();
    if (!start && !end) return null;
    if (!start || !end) {
        return `${label} : renseignez le début et la fin (ou laissez les deux vides).`;
    }
    if (!MessageHelper.isValidTimeFormat(start) || !MessageHelper.isValidTimeFormat(end)) {
        return `${label} : format horaire invalide (HH:MM attendu).`;
    }
    return null;
}

/**
 * Valide la configuration d'un preset avant enregistrement ou application.
 * @param {object} config - Configuration à valider
 * @returns {{valid: boolean, message: string}} Résultat de validation
 */
export function validatePresetConfig(config) {
    if (!config || typeof config !== 'object') {
        return { valid: false, message: 'Preset invalide.' };
    }
    const urls = config.urls_ssl;
    if (!urls || typeof urls !== 'object') {
        return { valid: false, message: 'Configuration URLs & SSL manquante.' };
    }
    if (urls.webhook_delivery_mode !== 'json' && urls.webhook_delivery_mode !== 'form') {
        return { valid: false, message: 'Mode d\'envoi HTTP invalide.' };
    }
    const absence = config.absence;
    if (!absence || typeof absence !== 'object') {
        return { valid: false, message: 'Configuration Absence Globale manquante.' };
    }
    if (absence.absence_pause_enabled) {
        const days = Array.isArray(absence.absence_pause_days) ? absence.absence_pause_days : [];
        if (days.length === 0) {
            return {
                valid: false,
                message: 'Sélectionnez au moins un jour lorsque l\'absence globale est activée.',
            };
        }
    }
    const globalError = _validateTimeWindow(config.global_time_window, 'Fenêtre Horaire');
    if (globalError) return { valid: false, message: globalError };
    const webhookError = _validateTimeWindow(config.webhook_time_window, 'Fenêtre Horaire Webhooks');
    if (webhookError) return { valid: false, message: webhookError };
    return { valid: true, message: '' };
}

/**
 * Applique un preset aux champs du formulaire sans toucher au routage.
 * @param {object} config - Configuration du preset
 */
export function applyPresetToForm(config) {
    const urls = config?.urls_ssl || {};
    const sslToggle = DOMHelper.getElement('sslVerifyToggle');
    if (sslToggle) sslToggle.checked = Boolean(urls.webhook_ssl_verify);
    const sendingToggle = DOMHelper.getElement('webhookSendingToggle');
    if (sendingToggle) sendingToggle.checked = Boolean(urls.webhook_sending_enabled);
    const modeSelect = DOMHelper.getElement('webhookDeliveryMode');
    if (modeSelect) modeSelect.value = urls.webhook_delivery_mode || 'json';
    const fallbackToggle = DOMHelper.getElement('webhookFallbackOn415Toggle');
    if (fallbackToggle) fallbackToggle.checked = Boolean(urls.webhook_fallback_on_415);

    const absence = config?.absence || {};
    const absenceToggle = DOMHelper.getElement('absencePauseToggle');
    if (absenceToggle) absenceToggle.checked = Boolean(absence.absence_pause_enabled);
    WebhookService.setAbsenceDayCheckboxes(absence.absence_pause_days || []);

    const globalWindow = config?.global_time_window || {};
    setSelectedOption(DOMHelper.getElement('webhooksTimeStart'), globalWindow.start || '');
    setSelectedOption(DOMHelper.getElement('webhooksTimeEnd'), globalWindow.end || '');
    renderTimeWindowDisplay(globalWindow.start || '', globalWindow.end || '');

    const webhookWindow = config?.webhook_time_window || {};
    setSelectedOption(DOMHelper.getElement('globalWebhookTimeStart'), webhookWindow.start || '');
    setSelectedOption(DOMHelper.getElement('globalWebhookTimeEnd'), webhookWindow.end || '');
}

/**
 * Construit le payload /api/webhooks/config pour un preset (sans URL).
 * @param {object} config - Configuration du preset
 * @returns {object} Payload API
 */
export function buildPresetConfigPayload(config) {
    const urls = config.urls_ssl;
    const absence = config.absence;
    return {
        webhook_ssl_verify: Boolean(urls.webhook_ssl_verify),
        webhook_sending_enabled: Boolean(urls.webhook_sending_enabled),
        webhook_delivery_mode: urls.webhook_delivery_mode || 'json',
        webhook_fallback_on_415: Boolean(urls.webhook_fallback_on_415),
        absence_pause_enabled: Boolean(absence.absence_pause_enabled),
        absence_pause_days: Array.isArray(absence.absence_pause_days)
            ? [...absence.absence_pause_days]
            : [],
    };
}

async function _saveConfigGroup(config) {
    try {
        const data = await ApiService.post('/api/webhooks/config', buildPresetConfigPayload(config));
        if (data?.success) return { success: true };
        return {
            success: false,
            message: data?.message || 'Erreur URLs & SSL / Absence Globale',
        };
    } catch (error) {
        return {
            success: false,
            message: MessageHelper.describeError(error, 'Erreur URLs & SSL / Absence Globale'),
        };
    }
}

async function _saveTimeWindowGroup(endpoint, window, label) {
    try {
        const start = String(window?.start || '').trim();
        const end = String(window?.end || '').trim();
        const data = await ApiService.post(endpoint, { start, end });
        if (data?.success) return { success: true };
        return { success: false, message: data?.message || `Erreur ${label}` };
    } catch (error) {
        return { success: false, message: MessageHelper.describeError(error, `Erreur ${label}`) };
    }
}

/**
 * Sauvegarde immédiatement la configuration d'un preset côté serveur.
 * @param {object} config - Configuration validée du preset
 * @returns {Promise<object>} Résultat par groupe + message d'échec
 */
export async function applyPresetConfiguration(config) {
    const result = {
        urlsAndAbsence: false,
        globalWindow: false,
        webhookWindow: false,
        failures: [],
    };
    const configResult = await _saveConfigGroup(config);
    result.urlsAndAbsence = configResult.success;
    if (!configResult.success) {
        result.failures.push(configResult.message);
    }
    const globalResult = await _saveTimeWindowGroup(
        '/api/set_webhook_time_window',
        config.global_time_window,
        'Fenêtre Horaire'
    );
    result.globalWindow = globalResult.success;
    if (!globalResult.success) {
        result.failures.push(globalResult.message);
    }
    const webhookResult = await _saveTimeWindowGroup(
        '/api/webhooks/time-window',
        config.webhook_time_window,
        'Fenêtre Horaire Webhooks'
    );
    result.webhookWindow = webhookResult.success;
    if (!webhookResult.success) {
        result.failures.push(webhookResult.message);
    }
    return result;
}

async function _reloadAppliedConfiguration() {
    try {
        await WebhookService.loadConfig();
    } catch (error) {
        console.warn('Impossible de recharger la configuration webhook après preset:', error);
    }
    await loadTimeWindow();
    await loadGlobalWebhookTimeWindow();
}

function _updatePanelsAfterApply(result) {
    updatePanelStatus('urls-ssl', result.urlsAndAbsence);
    updatePanelStatus('absence', result.urlsAndAbsence);
    if (result.urlsAndAbsence) {
        updatePanelIndicator('urls-ssl');
        updatePanelIndicator('absence');
    }
    const timeOk = result.globalWindow && result.webhookWindow;
    updatePanelStatus('time-window', timeOk);
    if (timeOk) updatePanelIndicator('time-window');
}

function _renderPresetOptions(selectedId = null) {
    const select = DOMHelper.getElement('webhookPresetSelect');
    if (!select) return;
    const previous = selectedId ?? select.value;
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = _presets.length ? 'Sélectionner un preset...' : 'Aucun preset enregistré';
    select.replaceChildren(placeholder);
    _presets.forEach((preset) => {
        const option = document.createElement('option');
        option.value = String(preset.id || '');
        option.textContent = String(preset.name || 'Preset sans nom');
        select.appendChild(option);
    });
    select.value = _presets.some((preset) => String(preset.id) === String(previous))
        ? String(previous)
        : '';
    _refreshActionAvailability();
}

function _refreshActionAvailability() {
    const hasSelection = Boolean(_getSelectedPreset());
    ['applyWebhookPresetBtn', 'updateWebhookPresetBtn', 'deleteWebhookPresetBtn'].forEach((id) => {
        const button = DOMHelper.getElement(id);
        if (button) button.disabled = _busy || !hasSelection;
    });
    const saveButton = DOMHelper.getElement('saveWebhookPresetBtn');
    if (saveButton) saveButton.disabled = _busy;
}

function _setControlsDisabled(disabled) {
    ['webhookPresetSelect', 'webhookPresetName'].forEach((id) => {
        const el = DOMHelper.getElement(id);
        if (el) el.disabled = disabled;
    });
}

function _beginBusy(button, label) {
    _busy = true;
    if (button) MessageHelper.setButtonLoading(button, true, label);
    _setControlsDisabled(true);
    _refreshActionAvailability();
}

function _endBusy(button) {
    if (button) MessageHelper.setButtonLoading(button, false);
    _busy = false;
    _setControlsDisabled(false);
    _refreshActionAvailability();
}

/**
 * Charge la liste des presets depuis le serveur.
 * @param {string|null} selectedId - Preset à sélectionner après rendu
 * @returns {Promise<boolean>} Succès du chargement
 */
export async function loadWebhookPresets(selectedId = null) {
    try {
        const data = await ApiService.get(PRESETS_ENDPOINT);
        if (!data?.success) {
            _presets = [];
            _renderPresetOptions(null);
            MessageHelper.showError(
                'webhookPresetsMsg',
                data?.message || 'Erreur lors du chargement des presets.'
            );
            return false;
        }
        _presets = Array.isArray(data.presets) ? data.presets : [];
        _renderPresetOptions(selectedId);
        return true;
    } catch (error) {
        _presets = [];
        _renderPresetOptions(null);
        MessageHelper.showError(
            'webhookPresetsMsg',
            MessageHelper.describeError(error, 'Erreur lors du chargement des presets.')
        );
        return false;
    }
}

/**
 * Enregistre la configuration actuelle sous un nouveau nom.
 * @param {string} name - Nom du preset
 * @returns {Promise<{success: boolean, message: string, preset?: object}>} Résultat
 */
export async function saveCurrentConfigAsPreset(name) {
    const trimmedName = String(name || '').trim();
    if (!trimmedName) {
        return { success: false, message: 'Saisissez un nom de preset.' };
    }
    const config = collectPresetConfig();
    const validation = validatePresetConfig(config);
    if (!validation.valid) {
        return { success: false, message: validation.message };
    }
    try {
        const data = await ApiService.post(PRESETS_ENDPOINT, {
            name: trimmedName,
            config,
        });
        if (!data?.success) {
            return {
                success: false,
                message: data?.message || 'Erreur lors de l\'enregistrement du preset.',
            };
        }
        _presets = Array.isArray(data.presets) ? data.presets : _presets;
        _renderPresetOptions(data.preset?.id || null);
        return { success: true, message: data.message || 'Preset enregistré.', preset: data.preset };
    } catch (error) {
        return {
            success: false,
            message: MessageHelper.describeError(
                error,
                'Erreur lors de l\'enregistrement du preset.'
            ),
        };
    }
}

/**
 * Met à jour le preset sélectionné avec la configuration actuelle.
 * @returns {Promise<{success: boolean, message: string, preset?: object}>} Résultat
 */
export async function updateSelectedPreset() {
    const preset = _getSelectedPreset();
    if (!preset) {
        return { success: false, message: 'Sélectionnez un preset à mettre à jour.' };
    }
    const config = collectPresetConfig();
    const validation = validatePresetConfig(config);
    if (!validation.valid) {
        return { success: false, message: validation.message };
    }
    try {
        const data = await ApiService.put(
            `${PRESETS_ENDPOINT}/${encodeURIComponent(preset.id)}`,
            { name: preset.name, config }
        );
        if (!data?.success) {
            return {
                success: false,
                message: data?.message || 'Erreur lors de la mise à jour du preset.',
            };
        }
        _presets = Array.isArray(data.presets) ? data.presets : _presets;
        _renderPresetOptions(data.preset?.id || preset.id);
        return { success: true, message: data.message || 'Preset mis à jour.' };
    } catch (error) {
        return {
            success: false,
            message: MessageHelper.describeError(error, 'Erreur lors de la mise à jour du preset.'),
        };
    }
}

/**
 * Supprime un preset côté serveur puis met à jour la liste.
 * @param {string} presetId - Identifiant du preset
 * @returns {Promise<{success: boolean, message: string}>} Résultat
 */
export async function deletePresetById(presetId) {
    try {
        const data = await ApiService.delete(
            `${PRESETS_ENDPOINT}/${encodeURIComponent(presetId)}`
        );
        if (!data?.success) {
            return {
                success: false,
                message: data?.message || 'Erreur lors de la suppression du preset.',
            };
        }
        _presets = Array.isArray(data.presets) ? data.presets : [];
        _renderPresetOptions(null);
        return { success: true, message: data.message || 'Preset supprimé.' };
    } catch (error) {
        return {
            success: false,
            message: MessageHelper.describeError(error, 'Erreur lors de la suppression du preset.'),
        };
    }
}

/**
 * Applique le preset sélectionné (formulaire + sauvegarde + rechargement).
 * @returns {Promise<{success: boolean, message: string}>} Résultat
 */
export async function applySelectedPreset() {
    const preset = _getSelectedPreset();
    if (!preset) {
        return { success: false, message: 'Sélectionnez un preset à appliquer.' };
    }
    const validation = validatePresetConfig(preset.config);
    if (!validation.valid) {
        return { success: false, message: validation.message };
    }
    applyPresetToForm(preset.config);
    const result = await applyPresetConfiguration(preset.config);
    await _reloadAppliedConfiguration();
    _updatePanelsAfterApply(result);
    if (result.failures.length === 0) {
        return {
            success: true,
            message: `Preset « ${preset.name} » appliqué et enregistré.`,
        };
    }
    return {
        success: false,
        message: `Preset appliqué partiellement : ${result.failures.join(' ; ')}`,
    };
}

async function _handleSavePreset() {
    const input = DOMHelper.getElement('webhookPresetName');
    const name = String(input?.value || '').trim();
    if (!name) {
        MessageHelper.showError('webhookPresetsMsg', 'Saisissez un nom de preset.');
        input?.focus();
        return;
    }
    const button = DOMHelper.getElement('saveWebhookPresetBtn');
    _beginBusy(button, '⏳ Enregistrement...');
    try {
        const result = await saveCurrentConfigAsPreset(name);
        if (result.success) {
            if (input) input.value = '';
            MessageHelper.showSuccess('webhookPresetsMsg', `Preset « ${name} » enregistré.`);
        } else {
            MessageHelper.showError('webhookPresetsMsg', result.message);
        }
    } finally {
        _endBusy(button);
    }
}

async function _handleUpdatePreset() {
    const preset = _getSelectedPreset();
    if (!preset) {
        MessageHelper.showError('webhookPresetsMsg', 'Sélectionnez un preset à mettre à jour.');
        return;
    }
    const button = DOMHelper.getElement('updateWebhookPresetBtn');
    _beginBusy(button, '⏳ Mise à jour...');
    try {
        const result = await updateSelectedPreset();
        if (result.success) {
            MessageHelper.showSuccess(
                'webhookPresetsMsg',
                `Preset « ${preset.name} » mis à jour.`
            );
        } else {
            MessageHelper.showError('webhookPresetsMsg', result.message);
        }
    } finally {
        _endBusy(button);
    }
}

async function _handleDeletePreset() {
    const preset = _getSelectedPreset();
    if (!preset) {
        MessageHelper.showError('webhookPresetsMsg', 'Sélectionnez un preset à supprimer.');
        return;
    }
    const confirmed = await confirmDialog(
        `Supprimer le preset « ${preset.name} » ? Cette action est irréversible.`,
        'Supprimer le preset ?'
    );
    if (!confirmed) return;
    const button = DOMHelper.getElement('deleteWebhookPresetBtn');
    _beginBusy(button, '⏳ Suppression...');
    try {
        const result = await deletePresetById(preset.id);
        if (result.success) {
            MessageHelper.showSuccess(
                'webhookPresetsMsg',
                `Preset « ${preset.name} » supprimé.`
            );
        } else {
            MessageHelper.showError('webhookPresetsMsg', result.message);
        }
    } finally {
        _endBusy(button);
    }
}

async function _handleApplyPreset() {
    const preset = _getSelectedPreset();
    if (!preset) {
        MessageHelper.showError('webhookPresetsMsg', 'Sélectionnez un preset à appliquer.');
        return;
    }
    const confirmed = await confirmDialog(
        `Appliquer le preset « ${preset.name} » ? Les réglages URLs & SSL, Absence Globale et Fenêtres Horaires seront remplacés immédiatement côté serveur. Le routage dynamique ne sera pas modifié.`,
        'Appliquer le preset ?'
    );
    if (!confirmed) return;
    const button = DOMHelper.getElement('applyWebhookPresetBtn');
    _beginBusy(button, '⏳ Application...');
    try {
        const result = await applySelectedPreset();
        if (result.success) {
            MessageHelper.showSuccess('webhookPresetsMsg', result.message);
        } else {
            MessageHelper.showError('webhookPresetsMsg', result.message);
        }
    } finally {
        _endBusy(button);
    }
}

function _addListener(identifier, type, handler) {
    const el = typeof identifier === 'string' ? DOMHelper.getElement(identifier) : identifier;
    if (!el) return;
    _listeners.add(el, type, handler);
}

/**
 * Initialise la carte des presets et charge la liste serveur.
 */
export async function initializeWebhookPresets() {
    const select = DOMHelper.getElement('webhookPresetSelect');
    if (!select) return;
    _addListener(select, 'change', _refreshActionAvailability);
    _addListener('saveWebhookPresetBtn', 'click', _handleSavePreset);
    _addListener('updateWebhookPresetBtn', 'click', _handleUpdatePreset);
    _addListener('deleteWebhookPresetBtn', 'click', _handleDeletePreset);
    _addListener('applyWebhookPresetBtn', 'click', _handleApplyPreset);
    _addListener('webhookPresetName', 'keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            _handleSavePreset();
        }
    });
    _refreshActionAvailability();
    await loadWebhookPresets();
}

export function destroy() {
    _listeners.removeAll();
}
