'use strict';

export interface SearchBusinessInfoArgs {
  query: string;
  tenant_id?: string;
}

/**
 * Business information lookup.
 *
 * In production, this would query a vector database (e.g., ChromaDB, Pinecone)
 * or a structured database with tenant-specific FAQ/knowledge base content.
 *
 * For the initial implementation, this returns static stub data keyed by
 * tenant_id. Replace with actual DB/vector search in production.
 */

type TenantKnowledge = {
  hours: string;
  address: string;
  services: string;
  pricing: string;
  policies: string;
};

const TENANT_KNOWLEDGE: Record<string, TenantKnowledge> = {
  negocio_a: {
    hours: 'Monday to Friday 8am–6pm, Saturday 9am–3pm, closed Sunday.',
    address: '123 Main Street, Kingston, Jamaica.',
    services: 'We offer haircuts, color treatments, and nail services.',
    pricing: 'Haircuts start at $2,500 JMD. Color from $4,500 JMD.',
    policies: 'Walk-ins welcome. Appointment preferred. 24h cancellation notice required.',
  },
  negocio_b: {
    hours: 'Monday to Saturday 7am–10pm, Sunday 10am–8pm.',
    address: '456 Ocean Avenue, Montego Bay, Jamaica.',
    services: 'Restaurant serving Jamaican and international cuisine. Takeout available.',
    pricing: 'Mains from $1,800 JMD. See our menu at negociob.com.',
    policies: 'No reservations for groups under 8. Large groups call ahead.',
  },
  test_tenant: {
    hours: 'Open 24/7 for testing purposes.',
    address: 'Test Address, Test City.',
    services: 'Test services.',
    pricing: 'Test pricing.',
    policies: 'Test policies.',
  },
};

const DEFAULT_KNOWLEDGE: TenantKnowledge = {
  hours: 'Business hours are not configured. Please call back during business hours.',
  address: 'Address information is not available.',
  services: 'Please contact us for information about our services.',
  pricing: 'Please contact us for pricing information.',
  policies: 'Please contact us for our policies.',
};

export async function searchBusinessInfo(
  args: SearchBusinessInfoArgs
): Promise<string> {
  const { query, tenant_id } = args;
  const knowledge = TENANT_KNOWLEDGE[tenant_id ?? ''] ?? DEFAULT_KNOWLEDGE;

  const q = query.toLowerCase();

  if (q.includes('hour') || q.includes('open') || q.includes('close') || q.includes('schedule')) {
    return knowledge.hours;
  }
  if (q.includes('address') || q.includes('location') || q.includes('where')) {
    return knowledge.address;
  }
  if (q.includes('service') || q.includes('offer') || q.includes('do')) {
    return knowledge.services;
  }
  if (q.includes('price') || q.includes('cost') || q.includes('how much') || q.includes('rate')) {
    return knowledge.pricing;
  }
  if (q.includes('policy') || q.includes('cancel') || q.includes('reservation') || q.includes('book')) {
    return knowledge.policies;
  }

  // Generic: return all
  return (
    `Hours: ${knowledge.hours} ` +
    `Location: ${knowledge.address} ` +
    `Services: ${knowledge.services}`
  );
}
