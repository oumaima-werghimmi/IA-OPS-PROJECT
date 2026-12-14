import { tool } from 'ai';
import { z } from 'zod';

export interface SkillModule {
  name: string;
  instructions: string;
  tools: Record<string, any>;
}

// Simulation d'une base de données métier
export const DB_CLIENTS = [
  { id: 'CLI-101', nom: 'Sophie Martin', email: 'sophie.martin@exemple.fr' },
  { id: 'CLI-202', nom: 'Lucas Bernard', email: 'lucas.b@exemple.fr' },
];

export const DB_COMMANDES = [
  { id: 'CMD-5001', clientId: 'CLI-101', statut: 'EN_PREPARATION', montant: 149.9 },
  { id: 'CMD-5002', clientId: 'CLI-101', statut: 'EXPEDIEE', montant: 45.0 },
  { id: 'CMD-5003', clientId: 'CLI-202', statut: 'EN_PREPARATION', montant: 89.0 },
];

const DB_COMMANDES_INITIAL = DB_COMMANDES.map((c) => ({ ...c }));
/** Remet la base simulée dans son état initial (utile pour rejouer les scénarios). */
export function resetDb() {
  DB_COMMANDES.splice(0, DB_COMMANDES.length, ...DB_COMMANDES_INITIAL.map((c) => ({ ...c })));
}

export const commandeSkill: SkillModule = {
  name: 'GestionCommandesSkill',
  instructions: `
    Règles métier du Skill Commandes :
    - Tu dois TOUJOURS identifier le client via 'rechercherClient' avant de consulter ou modifier ses commandes.
    - Une commande au statut 'EXPEDIEE' ne peut JAMAIS être annulée directement (propose un retour à la place).
    - Si un outil renvoie un statut 'error', lis attentivement 'actionCorrective' et corrige ton appel.
    - Réponds toujours dans la langue de l'utilisateur.
  `,
  tools: {
    rechercherClient: tool({
      description:
        "Recherche un client par son nom complet ou son email pour obtenir son identifiant unique (CLI-XXX).",
      inputSchema: z.object({
        requete: z.string().min(2).describe('Nom ou adresse email du client'),
      }),
      execute: async ({ requete }) => {
        const terme = requete.toLowerCase();
        const clientTrouve = DB_CLIENTS.find(
          (c) => c.nom.toLowerCase().includes(terme) || c.email.toLowerCase().includes(terme),
        );
        if (!clientTrouve) {
          return {
            status: 'error',
            raison: `Aucun client trouvé correspondant à "${requete}".`,
            actionCorrective: "Demande à l'utilisateur de préciser son adresse email exacte.",
          };
        }
        return { status: 'success', client: clientTrouve };
      },
    }),

    listerCommandesClient: tool({
      description: "Récupère l'historique des commandes d'un client à partir de son clientId.",
      inputSchema: z.object({
        clientId: z
          .string()
          .regex(/^CLI-\d{3}$/, 'Format attendu : CLI-XXX')
          .describe('Identifiant unique du client (ex: CLI-101)'),
      }),
      execute: async ({ clientId }) => {
        const commandes = DB_COMMANDES.filter((cmd) => cmd.clientId === clientId).map((c) => ({ ...c })); // copies : la trace garde l état au moment de l appel
        return { status: 'success', total: commandes.length, commandes };
      },
    }),

    annulerCommande: tool({
      description:
        "Annule une commande existante si et seulement si elle n'a pas encore été expédiée.",
      inputSchema: z.object({
        commandeId: z
          .string()
          .regex(/^CMD-\d{4}$/, 'Format attendu : CMD-XXXX')
          .describe('Identifiant de la commande à annuler'),
        motif: z.string().min(5).describe("Raison de l'annulation fournie par le client"),
      }),
      execute: async ({ commandeId, motif }) => {
        const commande = DB_COMMANDES.find((c) => c.id === commandeId);
        if (!commande) {
          return {
            status: 'error',
            raison: `La commande ${commandeId} n'existe pas.`,
            actionCorrective: 'Vérifie la liste des commandes du client via listerCommandesClient.',
          };
        }
        if (commande.statut === 'EXPEDIEE') {
          return {
            status: 'error',
            raison: `Impossible d'annuler ${commandeId} car son statut actuel est EXPEDIEE.`,
            actionCorrective:
              'Informe le client que le colis est déjà en transit et explique la procédure de retour.',
          };
        }
        commande.statut = 'ANNULEE';
        return {
          status: 'success',
          message: `La commande ${commandeId} (${commande.montant}€) a été annulée. Motif : ${motif}.`,
        };
      },
    }),
  },
};
