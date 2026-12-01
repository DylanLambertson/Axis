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
import { useEffect, useRef, useState, type Ref } from "react";
import type { ModuleContext } from "@axis/shell-sdk";
import { TEXT, sizeText } from "./text.js";
import { TreeController, type Entry, type Listing, type Shown, type TreeCalls, type TreeState } from "./treeState.js";

export { actionOf, childPath, shownOf, type Entry, type Listing, type Shown } from "./treeState.js";

/** The tree's two calls from the context: the module's literal pairs, each call's own signal passed through. */
export function treeCalls(ctx: Pick<ModuleContext, "daemon">): TreeCalls {
  return {
    list: (params, signal) => ctx.daemon.request("axis.files/1", "list", params, { signal }),
    read: (params, signal) => ctx.daemon.request("axis.files/1", "read", params, { signal }),
  };
}

export function TreeView({ ctx, workspaceId }: { readonly ctx: ModuleContext; readonly workspaceId: string }) {
  const [state, setState] = useState<TreeState>({ path: "", trail: [], listing: { kind: "loading" }, shown: { kind: "none" } });
  const [tree, setTree] = useState<TreeController | undefined>(undefined);
  useEffect(() => {
    const controller = new TreeController(treeCalls(ctx), workspaceId, setState);
    setTree(controller);
    controller.go("");
    return () => controller.dispose();
  }, [ctx, workspaceId]);
  // A folder change replaces the button that asked for it: focus goes to the folder's heading, not to the page body.
  const heading = useRef<HTMLHeadingElement>(null);
  const seenPath = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (seenPath.current !== undefined && seenPath.current !== state.path) heading.current?.focus();
    seenPath.current = state.path;
  }, [state.path]);
  return (
    <TreeBody
      state={state}
      headingRef={heading}
      onOpen={(e) => tree?.open(e)}
      onMore={() => tree?.more()}
      onRetry={() => tree?.retry()}
      {...(state.path === "" ? {} : { onUp: () => tree?.up() })}
    />
  );
}

/**
 * What the polite status line says: one closed sentence for the page's state. A settled file pane first, then a refused next
 * page, then anything still loading, then the folder.
 */
export function announcementOf(listing: Listing, shown: Shown): string {
  switch (shown.kind) {
    case "text":
      return TEXT.fileShown;
    case "sensitive":
      return TEXT.sensitive;
    case "notShown":
      return `${TEXT.notShown} (${sizeText(shown.size)})`;
    case "failed":
      return shown.text;
    case "loading":
    case "none":
      break;
  }
  if (listing.kind === "ready" && typeof listing.more === "object") return listing.more.failed;
  if (shown.kind === "loading" || listing.kind === "loading") return TEXT.loading;
  if (listing.kind === "failed") return listing.text;
  return TEXT.folderShown;
}

/** The tree's page from its state alone: what each state shows, with no daemon call of its own. */
export function TreeBody({ state, headingRef, onOpen, onMore, onRetry, onUp }: { readonly state: TreeState; readonly headingRef?: Ref<HTMLHeadingElement>; readonly onOpen: (entry: Entry) => void; readonly onMore: () => void; readonly onRetry: () => void; readonly onUp?: () => void }) {
  const { listing, shown } = state;
  return (
    <div className="axis-files">
      <h2 className="axis-files__where" tabIndex={-1} ref={headingRef}>
        {[TEXT.root, ...state.trail].join(" / ")}
      </h2>
      <p className="axis-files__live" role="status">
        {announcementOf(listing, shown)}
      </p>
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
          <p className="axis-files__state">{listing.text}</p>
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
          {typeof listing.more === "object" && <p className="axis-files__state">{listing.more.failed}</p>}
          {listing.capped === true && <p className="axis-files__state">{TEXT.capped}</p>}
        </>
      )}
      {shown.kind !== "none" && state.file !== undefined && <h3 className="axis-files__file">{state.file}</h3>}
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
      return <p className="axis-files__state">{shown.text}</p>;
    case "text":
      return (
        <>
          {shown.suspicious && <p className="axis-files__state axis-files__state--sensitive">{TEXT.suspicious}</p>}
          <pre className="axis-files__text">{shown.text}</pre>
        </>
      );
  }
}
