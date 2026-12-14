import { z } from 'zod';

export const ArticleCommandeSchema = z.object({
  nomProduit: z.string().describe('Nom normalisé du produit'),
  quantite: z.number().int().min(1).describe('Quantité commandée (minimum 1)'),
  prixUnitaire: z.number().positive(),
});

export const ExtractionCommandeSchema = z.object({
  clientNom: z.string(),
  statut: z.enum(['payée', 'en_attente', 'annulée']),
  articles: z.array(ArticleCommandeSchema),
  montantTotal: z.number(),
});

export type ExtractionCommande = z.infer<typeof ExtractionCommandeSchema>;
