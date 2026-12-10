import { isCompilation, isEntity } from '@kompakkt/common';
import { ObjectId } from 'mongodb';
import { err } from 'src/logger';
import { profileCollection } from 'src/mongo';

type AgentDocument = {
  profile?: { profileId?: unknown } | null;
  profileName?: string;
};

type MetadataEntityLike = {
  persons?: unknown[];
  institutions?: unknown[];
  phyObjs?: unknown;
};

const collectAgentsFromMetadataEntity = (entity: unknown, agents: AgentDocument[]) => {
  if (!entity || typeof entity !== 'object') return;
  const digitalEntity = (entity as { relatedDigitalEntity?: unknown }).relatedDigitalEntity;
  if (!digitalEntity || typeof digitalEntity !== 'object') return;
  const { persons, institutions, phyObjs } = digitalEntity as MetadataEntityLike;
  for (const agent of [...(persons ?? []), ...(institutions ?? [])]) {
    if (agent && typeof agent === 'object') agents.push(agent as AgentDocument);
  }
  // phyObjs is a single inline object since the agent inlining; tolerate a
  // legacy array shape defensively.
  const phyObjsRaw = phyObjs;
  const phyObjsList = Array.isArray(phyObjsRaw) ? phyObjsRaw : phyObjsRaw ? [phyObjsRaw] : [];
  for (const phyObj of phyObjsList as MetadataEntityLike[]) {
    if (!phyObj || typeof phyObj !== 'object') continue;
    for (const agent of [...(phyObj.persons ?? []), ...(phyObj.institutions ?? [])]) {
      if (agent && typeof agent === 'object') agents.push(agent as AgentDocument);
    }
  }
};

const collectAgents = (document: unknown): AgentDocument[] => {
  const agents: AgentDocument[] = [];
  if (isEntity(document)) collectAgentsFromMetadataEntity(document, agents);
  if (isCompilation(document)) {
    const entities = (document as unknown as { entities?: Record<string, unknown> }).entities ?? {};
    for (const entity of Object.values(entities)) {
      collectAgentsFromMetadataEntity(entity, agents);
    }
  }
  return agents;
};

/**
 * Replaces `{profileId, type}` references on resolved metadata agents with an
 * indexable `profileName` (the profile's displayName) fetched in one batch.
 * Mutates the given document and removes stale names; no-op when no profile
 * references exist.
 */
export const injectProfileNames = async (document: unknown): Promise<void> => {
  const agents = collectAgents(document);
  const profileIds = new Set<string>();
  for (const agent of agents) {
    const profileId = agent.profile?.profileId;
    if (typeof profileId === 'string' && ObjectId.isValid(profileId)) profileIds.add(profileId);
  }
  if (profileIds.size === 0) return;

  const profiles = await profileCollection
    .find(
      { _id: { $in: [...profileIds].map(id => new ObjectId(id)) } },
      { projection: { displayName: 1 } },
    )
    .toArray()
    .catch(error => {
      err('Failed to fetch profile display names for the search index:', error);
      return [];
    });

  const names = new Map(profiles.map(profile => [profile._id.toString(), profile.displayName]));
  for (const agent of agents) {
    const profileId = agent.profile?.profileId;
    const displayName = typeof profileId === 'string' ? names.get(profileId) : undefined;
    if (displayName) agent.profileName = displayName;
    else delete agent.profileName;
  }
};
