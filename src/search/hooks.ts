import { Collection, isCompilation, isDigitalEntity, isEntity } from '@kompakkt/common';
import { log } from 'src/logger';
import { HookManager } from 'src/routers/modules/api.v1/hooks';
import {
  RESOLVE_FULL_DEPTH,
  resolveCompilation,
  resolveEntity,
} from 'src/routers/modules/api.v1/resolving-strategies';
import { findParentCompilations, findParentEntities } from 'src/util/cascade-helpers';
import { searchService } from 'src/search';
import { injectProfileNames } from 'src/search/profile-names';
import {
  reindexEntitiesForInstitutions,
  reindexEntitiesForPersons,
} from 'src/search/entity-propagation';

HookManager.addHook({
  collection: Collection.entity,
  type: 'afterSave',
  callback: async entity => {
    if (isEntity(entity)) {
      log(`Re-indexing document ${entity._id} using afterSave hook`);
      await injectProfileNames(entity);
      searchService.updateDocument(Collection.entity, entity);
      findParentCompilations(entity)
        .then(parentCompilations => {
          return Promise.all(
            parentCompilations.map(compilation =>
              resolveCompilation(compilation, RESOLVE_FULL_DEPTH),
            ),
          );
        })
        .then(resolvedCompilations => {
          for (const compilation of resolvedCompilations) {
            if (!isCompilation(compilation)) continue;
            void injectProfileNames(compilation).then(() => {
              searchService.updateDocument(Collection.compilation, compilation);
            });
          }
        });
    }
    return entity;
  },
});

HookManager.addHook({
  collection: Collection.compilation,
  type: 'afterSave',
  callback: async compilation => {
    if (isCompilation(compilation)) {
      log(`Re-indexing document ${compilation._id} using afterSave hook`);
      await injectProfileNames(compilation);
      searchService.updateDocument(Collection.compilation, compilation);
    }
    return compilation;
  },
});

HookManager.addHook({
  collection: Collection.entity,
  type: 'onDelete',
  callback: async entity => {
    if (isEntity(entity)) {
      log(`Deleting document ${entity._id} from search index using onDelete hook`);
      searchService.deleteDocument(Collection.entity, entity);
    }
    return entity;
  },
});

HookManager.addHook({
  collection: Collection.compilation,
  type: 'onDelete',
  callback: async compilation => {
    if (isCompilation(compilation)) {
      log(`Deleting document ${compilation._id} from search index using onDelete hook`);
      searchService.deleteDocument(Collection.compilation, compilation);
    }

    return compilation;
  },
});

HookManager.addHook({
  collection: Collection.digitalentity,
  type: 'afterSave',
  callback: async digitalEntity => {
    if (isDigitalEntity(digitalEntity)) {
      log(`Re-indexing digital entity ${digitalEntity._id} using afterSave hook`);
      findParentEntities(digitalEntity)
        .then(parentEntities => {
          return Promise.all(
            parentEntities.map(parentEntity => resolveEntity(parentEntity, RESOLVE_FULL_DEPTH)),
          );
        })
        .then(async resolvedEntities => {
          for (const resolvedEntity of resolvedEntities) {
            if (!isEntity(resolvedEntity)) continue;
            await injectProfileNames(resolvedEntity);
            searchService.updateDocument(Collection.entity, resolvedEntity);
          }
        });
    }
    return digitalEntity;
  },
});

HookManager.addHook({
  collection: Collection.person,
  type: 'afterSave',
  callback: async person => {
    // Metadata changes (e.g. an associated profile) must propagate to the
    // entity index, which works on resolved entities embedding agent copies.
    void reindexEntitiesForPersons([person._id.toString()]);
    return person;
  },
});

HookManager.addHook({
  collection: Collection.institution,
  type: 'afterSave',
  callback: async institution => {
    void reindexEntitiesForInstitutions([institution._id.toString()]);
    return institution;
  },
});
