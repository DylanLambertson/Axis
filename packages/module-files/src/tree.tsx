// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module's tree of one workspace (OS-14a): a folder's entries, page by page, and one file's text. Read only.
//
// - An entry is shown by its `displayName` only (the core's reader cleaned it); its `name` is only ever sent back, in the
//   next path, and never shown.
// - A file's text is shown only as ONE text node in a <pre>; nothing in it becomes an element or an attribute.
// - A symlink is shown as a link (and whether it points outside the project) and never opened: no list or read follows it.
// - A sensitive file is the closed state "Sensitive file: not shown": no read is sent and nothing here can reveal it
//   (revealing is a separate, audited action; this module never sends that parameter).
// - Binary content, and text the service did not send whole, is "Not shown here" with its size.
// - A refused call shows its closed sentence (failureText), never the error's text; the core's in-flight cap is "Busy".
import { useEffect, useState } from "react";
import type { ModuleContext } from "@axis/shell-sdk";
import { TEXT, sizeText } from "./text.js";
import { TreeController, parentOf, type Entry, type Listing, type Shown, type TreeState } from "./treeState.js";

export { actionOf, childPath, shownOf, type Entry, type Listing, type Shown } from "./treeState.js";

export function TreeView({ ctx, workspaceId }: { readonly ctx: ModuleContext; readonly workspaceId: string }) {
  const [state, setState] = useState<TreeState>({ path: "", listing: { kind: "loading" }, shown: { kind: "none" } });
  const [tree, setTree] = useState<TreeController | undefined>(undefined);
  useEffect(() => {
    const controller = new TreeController(ctx, workspaceId, setState);
    setTree(controller);
    controller.go("");
    return () => controller.dispose();
  }, [ctx, workspaceId]);
  const up = parentOf(state.path);
  return (
    <TreeBody
      listing={state.listing}
      shown={state.shown}
      onOpen={(e) => tree?.open(e)}
      onMore={() => tree?.more()}
      onRetry={() => tree?.retry()}
      {...(up === undefined ? {} : { onUp: () => tree?.go(up) })}
    />
  );
}

/** The tree's page from its state alone: what each state shows, with no daemon call of its own. */
export function TreeBody({ listing, shown, onOpen, onMore, onRetry, onUp }: { readonly listing: Listing; readonly shown: Shown; readonly onOpen: (entry: Entry) => void; readonly onMore: () => void; readonly onRetry: () => void; readonly onUp?: () => void }) {
  return (
    <div className="axis-files">
      {onUp !== undefined && (
        <div className="axis-files__bar">
          <button type="button" className="axis-btn" onClick={onUp}>
            {TEXT.up}
          </button>
        </div>
      )}
      {listing.kind === "loading" && <p className="axis-files__state">{TEXT.loading}</p>}
      {listing.kind === "failed" && (
        <>
          <p className="axis-files__state" role="status">
            {listing.text}
          </p>
          <div className="axis-files__bar">
            <button type="button" className="axis-btn" onClick={onRetry}>
              {TEXT.retry}
            </button>
          </div>
        </>
      )}
      {listing.kind === "ready" && (
        <>
          {listing.entries.length === 0 && <p className="axis-files__state">{TEXT.empty}</p>}
          <ul className="axis-files__list">
            {listing.entries.map((e, i) => (
              <li key={i} className={`axis-files__row axis-files__row--${e.kind}`}>
                <EntryRow entry={e} onOpen={onOpen} />
              </li>
            ))}
          </ul>
          {listing.nextCursor !== undefined && (
            <button type="button" className="axis-btn" disabled={listing.more === "loading"} onClick={onMore}>
              {TEXT.more}
            </button>
          )}
          {typeof listing.more === "object" && (
            <p className="axis-files__state" role="status">
              {listing.more.failed}
            </p>
          )}
        </>
      )}
      <FilePane shown={shown} />
    </div>
  );
}

/** One entry: a button for a folder or a file the service named; a symlink, a special file or an unnamed entry is text. */
function EntryRow({ entry, onOpen }: { readonly entry: Entry; readonly onOpen: (entry: Entry) => void }) {
  const note = entry.kind === "symlink" ? (entry.escapes === true ? TEXT.outside : TEXT.inside) : entry.kind === "other" ? TEXT.other : entry.name === null ? TEXT.unnamed : undefined;
  if (note !== undefined) {
    return (
      <span>
        <span className="axis-files__name">{entry.displayName}</span> <span className="axis-files__note">{note}</span>
      </span>
    );
  }
  return (
    <button type="button" className="axis-files__open" onClick={() => onOpen(entry)}>
      {entry.displayName}
    </button>
  );
}

function FilePane({ shown }: { readonly shown: Shown }) {
  switch (shown.kind) {
    case "none":
      return null;
    case "loading":
      return <p className="axis-files__state">{TEXT.loading}</p>;
    case "sensitive":
      return <p className="axis-files__state axis-files__state--sensitive">{TEXT.sensitive}</p>;
    case "notShown":
      return <p className="axis-files__state">{`${TEXT.notShown} (${sizeText(shown.size)})`}</p>;
    case "failed":
      return (
        <p className="axis-files__state" role="status">
          {shown.text}
        </p>
      );
    case "text":
      return (
        <>
          {shown.suspicious && <p className="axis-files__state axis-files__state--sensitive">{TEXT.suspicious}</p>}
          <pre className="axis-files__text">{shown.text}</pre>
        </>
      );
  }
}
