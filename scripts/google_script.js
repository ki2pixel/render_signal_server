function processWebhookTransfer() {
  // --- CONFIGURATION ---
  // L'URL de votre route "Ingress" créée à l'étape précédente en Python
  const SERVER_URL = "https://render-signal-server-latest.onrender.com/api/ingress/gmail";
  // Le token défini dans votre fichier settings.py (PROCESS_API_TOKEN)
  const API_TOKEN = PropertiesService.getScriptProperties().getProperty("PROCESS_API_TOKEN") || "";
  // Le nom exact du libellé créé dans Gmail
  const LABEL_NAME = "A_TRANSFERER_WEBHOOK";

  // Nombre de tentatives par appel (1 = pas de retry)
  const MAX_ATTEMPTS = 3;
  // Délai de base du backoff exponentiel (2s, 4s, 8s...)
  const RETRY_BASE_MS = 2000;
  // Lot réduit : les logs Render montrent des exécutions de ~8 min, signe de
  // dépassement de la limite des 6 min impostée par Apps Script.
  const BATCH_SIZE = 10;
  // On rend la main avant la limite dure pour laisser le déclencheur suivant reprendre.
  const TIME_BUDGET_MS = 4 * 60 * 1000;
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

  try {
    const label = retry_(() => GmailApp.getUserLabelByName(LABEL_NAME), MAX_ATTEMPTS, RETRY_BASE_MS);

    // Sécurité : si le libellé n'existe pas encore
    if (!label) {
      console.log("Le libellé " + LABEL_NAME + " n'existe pas.");
      return;
    }

    // On cherche les threads qui ont ce label (pour éviter de renvoyer 50 fois le même historique)
    const threads = retry_(() => label.getThreads(0, BATCH_SIZE), MAX_ATTEMPTS, RETRY_BASE_MS);

    if (threads.length === 0) {
      console.log("Aucun mail à traiter.");
      return;
    }

    let budgetExceeded = false;

    for (const thread of threads) {
      if (Date.now() - startedAt > TIME_BUDGET_MS) {
        console.warn("Budget de temps épuisé, reliquat traité au prochain déclenchement.");
        budgetExceeded = true;
        break;
      }

      const messages = retry_(() => thread.getMessages(), MAX_ATTEMPTS, RETRY_BASE_MS);
      let processedCount = 0;
      let hasErrors = false;

      // Priorité aux messages non lus ; si aucun message n'est marqué non lu
      // (ex: l'utilisateur a ouvert le mail ou un client de messagerie l'a prévisualisé avant le déclencheur),
      // on traite au minimum le dernier message reçu dans ce fil portant le libellé.
      const unreadMessages = messages.filter(m => m.isUnread());
      const messagesToProcess = unreadMessages.length > 0 ? unreadMessages : (messages.length > 0 ? [messages[messages.length - 1]] : []);

      for (const message of messagesToProcess) {
        if (Date.now() - startedAt > TIME_BUDGET_MS) {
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
            const r = UrlFetchApp.fetch(SERVER_URL, options);
            const code = r.getResponseCode();
            // 5xx / 429 / 408 sont transitoires : on retente. Les autres codes sont définitifs.
            if (code >= 500 || code === 429 || code === 408) {
              throw new Error("HTTP " + code + " : " + r.getContentText().substring(0, 200));
            }
            return r;
          }, MAX_ATTEMPTS, RETRY_BASE_MS);

          if (response.getResponseCode() === 200) {
            console.log("Succès pour : " + payload.subject);
            processedCount++;
          } else {
            console.error("Erreur Serveur (" + response.getResponseCode() + ") : " + response.getContentText());
            hasErrors = true;
          }
        } catch (e) {
          console.error("Erreur après " + MAX_ATTEMPTS + " tentatives : " + e.toString());
          hasErrors = true;
        }
      }

      // On ne retire le label QUE si au moins un message a été transmis avec succès et sans erreur
      if (processedCount > 0 && !hasErrors) {
        retry_(() => thread.removeLabel(label), MAX_ATTEMPTS, RETRY_BASE_MS);
      } else {
        console.log(
          "Thread non terminé (erreurs ou aucun message traité). Label conservé pour retenter plus tard."
        );
      }
    }

    if (budgetExceeded) {
      console.log("Exécution interrompue par le budget de temps, le reste sera repris.");
    }
  } finally {
    lock.releaseLock();
  }
}

// Retry générique avec backoff exponentiel et jitter, pour absorber les
// "server error" transitoires d'Apps Script comme les erreurs réseau.
function retry_(fn, maxAttempts, baseDelayMs) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (e) {
      lastError = e;
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500);
        console.warn("Tentative " + attempt + "/" + maxAttempts + " échouée, nouvel essai dans " + delay + " ms : " + e.toString());
        Utilities.sleep(delay);
      }
    }
  }

  throw lastError;
}
