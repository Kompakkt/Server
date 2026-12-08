import {
  Collection,
  type IAnnotation,
  type ICompilation,
  type IDigitalEntity,
  type IDocument,
  type IEntity,
  type IPhysicalEntity,
  type IUserData,
} from '@kompakkt/common';
import { info } from 'src/logger';
import type { ServerDocument } from 'src/util/document-with-objectid-type';

export type HookOptions = { skipWikibaseCache?: boolean };

export type HookFn<T extends ServerDocument<IDocument>> = (
  doc: T,
  userdata?: ServerDocument<IUserData>,
  options?: HookOptions,
) => Promise<T>;
export type HookType = 'onTransform' | 'onResolve' | 'onDelete' | 'afterSave';

const createHookGroup = <T extends ServerDocument<IDocument>>(): Record<
  HookType,
  Array<HookFn<T>>
> => {
  const hooks = {
    onTransform: [],
    onResolve: [],
    onDelete: [],
    afterSave: [],
  };
  return hooks;
};

export const HookManager = new (class {
  public readonly hooks = {
    [Collection.annotation]: createHookGroup<ServerDocument<IAnnotation>>(),
    [Collection.compilation]: createHookGroup<ServerDocument<ICompilation>>(),
    [Collection.digitalentity]: createHookGroup<ServerDocument<IDigitalEntity>>(),
    [Collection.entity]: createHookGroup<ServerDocument<IEntity>>(),
    [Collection.physicalentity]: createHookGroup<ServerDocument<IPhysicalEntity>>(),
  };

  public addHook<T extends ServerDocument<IDocument>>(hook: {
    collection: Collection;
    callback: HookFn<T>;
    type: HookType;
  }) {
    (this.hooks[hook.collection][hook.type] as unknown as Array<HookFn<T>>).push(hook.callback);
  }

  public async runHooks<T extends ServerDocument<IDocument>>(
    collection: Collection,
    type: HookType,
    doc: T,
    userdata?: ServerDocument<IUserData>,
    options?: HookOptions,
  ): Promise<T> {
    const hooks = this.hooks[collection][type] as unknown as Array<HookFn<T>>;

    let currentDoc = doc;

    for (const hook of hooks) {
      try {
        currentDoc = await hook(structuredClone(currentDoc), userdata, options);
      } catch (error) {
        info('Failed to run hook', error);
      }
    }

    return currentDoc;
  }
})();
