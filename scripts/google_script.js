function processWebhookTransfer() {
  // --- CONFIGURATION ---
  // L'URL de votre route "Ingress" créée à l'étape précédente en Python
  const SERVER_URL = "https://render-signal-server-latest.onrender.com/api/ingress/gmail";
  // Le token défini dans votre fichier settings.py (PROCESS_API_TOKEN)
  const API_TOKEN = PropertiesService.getScriptProperties().getProperty("PROCESS_API_TOKEN") || "";
  // Le nom exact du libellé créé dans Gmail
  const LABEL_NAME = "A_TRANSFERER_WEBHOOK";

  // Pas de retry HTTP immédiat : UrlFetchApp.fetch n'a pas de timeout configurable et un
  // cold start / blocage Render peut déjà consommer plusieurs minutes. En cas d'échec, le
  // libellé Gmail est conservé pour que le déclencheur suivant reprenne proprement.
  const HTTP_MAX_ATTEMPTS = 1;
  // Retry léger réservé aux appels rapides GmailApp (erreurs transitoires internes).
  const GMAIL_MAX_ATTEMPTS = 2;
  // Délai de base du backoff exponentiel (2s, 4s...)
  const RETRY_BASE_MS = 2000;
  // Lot réduit pour éviter d'accumuler trop de latence réseau sur une seule exécution.
  const BATCH_SIZE = 5;
  // On rend la main bien avant la limite dure (~6 min) d'Apps Script pour éviter qu'un
  // appel HTTP lent suivi d'un second n'atteigne le kill brutal à 8 min.
  const TIME_BUDGET_MS = 3 * 60 * 1000;
  // ---------------------

  if (!API_TOKEN) {
    console.log("PROCESS_API_TOKEN manquant dans les Script Properties.");
    return;
  }

  // Une exécution lente ne doit pas se chevaucher avec la suivante : c'est le
  // scénario le plus probable des "server error" à répétition.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    console.log("Exécution précédente toujours en cours, on passe ce tour.");
    return;
  }

  const startedAt = Date.now();
  const deadlineAt = startedAt + TIME_BUDGET_MS;

  try {
    const label = retry_(() => GmailApp.getUserLabelByName(LABEL_NAME), GMAIL_MAX_ATTEMPTS, RETRY_BASE_MS, deadlineAt);

    // Sécurité : si le libellé n'existe pas encore
    if (!label) {
      console.log("Le libellé " + LABEL_NAME + " n'existe pas.");
      return;
    }

    // On cherche les threads qui ont ce label (pour éviter de renvoyer 50 fois le même historique)
    const threads = retry_(() => label.getThreads(0, BATCH_SIZE), GMAIL_MAX_ATTEMPTS, RETRY_BASE_MS, deadlineAt);

    if (threads.length === 0) {
      console.log("Aucun mail à traiter.");
      return;
    }

    let budgetExceeded = false;

    for (const thread of threads) {
      if (Date.now() >= deadlineAt) {
        console.warn("Budget de temps épuisé, reliquat traité au prochain déclenchement.");
        budgetExceeded = true;
        break;
      }

      const messages = retry_(() => thread.getMessages(), GMAIL_MAX_ATTEMPTS, RETRY_BASE_MS, deadlineAt);
      let processedCount = 0;
      let hasErrors = false;

      // Priorité aux messages non lus ; si aucun message n'est marqué non lu
      // (ex: l'utilisateur a ouvert le mail ou un client de messagerie l'a prévisualisé avant le déclencheur),
      // on traite au minimum le dernier message reçu dans ce fil portant le libellé.
      const unreadMessages = messages.filter(m => m.isUnread());
      const messagesToProcess = unreadMessages.length > 0 ? unreadMessages : (messages.length > 0 ? [messages[messages.length - 1]] : []);

      for (const message of messagesToProcess) {
        if (Date.now() >= deadlineAt) {
          console.warn("Budget de temps épuisé pendant un thread, reprise au prochain déclenchement.");
          budgetExceeded = true;
          hasErrors = true;
          break;
        }

        const payload = {
          "subject": message.getSubject(),
          "sender": message.getFrom(), // "Nom <email@domaine.com>"
          "date": message.getDate().toISOString(),
          "body": message.getBody() || message.getPlainBody(), // HTML si disponible, sinon texte brut (évite 'Missing field: body' sur emails texte pur)
          "snippet": message.getPlainBody().substring(0, 200) // Pour les logs
        };

        const options = {
          "method": "post",
          "contentType": "application/json",
          "headers": {
            "Authorization": "Bearer " + API_TOKEN,
            "X-Source": "GoogleAppsScript"
          },
          "payload": JSON.stringify(payload),
          "muteHttpExceptions": true // Pour pouvoir lire le corps de l'erreur si échec
        };

        try {
          const response = retry_(() => {
            // Trace juste avant l'appel réseau : si le script est tué à 8 min, le dernier log
            // confirme que UrlFetchApp.fetch est resté bloqué côté Render.
            console.log("Envoi vers Render : " + payload.subject);
            const r = UrlFetchApp.fetch(SERVER_URL, options);
            const code = r.getResponseCode();
            // 5xx / 429 / 408 sont transitoires : on laisse le déclencheur suivant retenter (ou retry si configuré).
            if (code >= 500 || code === 429 || code === 408) {
              throw new Error("HTTP " + code + " : " + r.getContentText().substring(0, 200));
            }
            return r;
          }, HTTP_MAX_ATTEMPTS, RETRY_BASE_MS, deadlineAt);

          if (response.getResponseCode() === 200) {
            console.log("Succès pour : " + payload.subject);
            processedCount++;
          } else {
            console.error("Erreur Serveur (" + response.getResponseCode() + ") : " + response.getContentText().substring(0, 500));
            hasErrors = true;
          }
        } catch (e) {
          console.error(
            "Erreur HTTP (tentatives=" + HTTP_MAX_ATTEMPTS + ") pour « " + payload.subject + " » : " + String(e)
          );
          hasErrors = true;
        }
      }

      // On ne retire le label QUE si au moins un message a été transmis avec succès et sans erreur
      if (processedCount > 0 && !hasErrors) {
        retry_(() => thread.removeLabel(label), GMAIL_MAX_ATTEMPTS, RETRY_BASE_MS, deadlineAt);
      } else {
        console.log(
          "Thread non terminé (erreurs ou aucun message traité). Label conservé pour retenter plus tard."
        );
      }

      if (budgetExceeded) {
        break;
      }
    }

    if (budgetExceeded) {
      console.log("Exécution interrompue par le budget de temps, le reste sera repris.");
    }
  } catch (e) {
    // Capture les erreurs transitoires (ex: GmailApp) pour éviter les e-mails d'alerte rouge
    // d'Apps Script ; les libellés conservés permettront la reprise au tour suivant.
    console.error("Erreur globale processWebhookTransfer : " + (e && e.stack ? e.stack : String(e)));
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {
      console.warn("Impossible de libérer le verrou Apps Script : " + String(releaseErr));
    }
  }
}

// Retry générique avec backoff exponentiel, jitter et respect du budget temps,
// pour absorber les erreurs transitoires sans dépasser la limite d'exécution.
function retry_(fn, maxAttempts, baseDelayMs, deadlineAt) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (e) {
      lastError = e;
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500);
        if (typeof deadlineAt === "number" && Date.now() + delay >= deadlineAt) {
          console.warn("Budget de temps insuffisant pour retenter : " + String(e));
          break;
        }
        console.warn("Tentative " + attempt + "/" + maxAttempts + " échouée, nouvel essai dans " + delay + " ms : " + String(e));
        Utilities.sleep(delay);
      }
    }
  }

  throw lastError;
}
