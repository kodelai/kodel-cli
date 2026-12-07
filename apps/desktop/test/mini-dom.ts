/**
 * The least of a browser's document that Preact and the shared screens need to render under Bun, for tests that look
 * at the elements a render left (which stayed, which were made afresh). It lays nothing out and runs no CSS; an
 * attribute is a string in a map, an event is a call of the listeners of its exact name.
 */

class MiniNode {
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  readonly nodeType: number = 1;

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes;
    if (!siblings) return null;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  insertBefore(node: MiniNode, ref: MiniNode | null): MiniNode {
    node.remove();
    const at = ref === null ? -1 : this.childNodes.indexOf(ref);
    if (at < 0) this.childNodes.push(node);
    else this.childNodes.splice(at, 0, node);
    node.parentNode = this as unknown as MiniElement;
    return node;
  }
  appendChild(node: MiniNode): MiniNode {
    return this.insertBefore(node, null);
  }
  removeChild(node: MiniNode): MiniNode {
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  contains(other: MiniNode | null): boolean {
    for (let n: MiniNode | null = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
}

class MiniText extends MiniNode {
  override readonly nodeType = 3;
  constructor(public data: string) {
    super();
  }
  override get textContent(): string {
    return this.data;
  }
}

type Listener = (e: unknown) => void;

export class MiniElement extends MiniNode {
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> & { setProperty(k: string, v: string): void } = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
  } as Record<string, string> & { setProperty(k: string, v: string): void };
  private readonly listeners = new Map<string, Set<Listener>>();
  innerHTML = "";

  constructor(
    readonly localName: string,
    readonly namespaceURI: string | null = null,
  ) {
    super();
  }
  get tagName(): string {
    return this.localName.toUpperCase();
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  /**
   * Calls the listeners of `type` on this element alone, as Preact's own proxy expects them to be called. An element
   * here has no `onclick` property, so Preact listens under the prop's own case (`Click`): that name is called too.
   */
  fire(type: string): void {
    const cased = `${type.charAt(0).toUpperCase()}${type.slice(1)}`;
    for (const name of [type, cased]) {
      const event = {
        type: name,
        target: this,
        currentTarget: this,
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
      };
      for (const l of [...(this.listeners.get(name) ?? [])]) l.call(this, event);
    }
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }
  scrollTo(): void {}
  focus(): void {}
  /** Every element under this one, in document order, that `match` takes. */
  all(match: (e: MiniElement) => boolean): MiniElement[] {
    const found: MiniElement[] = [];
    const walk = (n: MiniNode) => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (match(c)) found.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return found;
  }
  /** The first element with this class, or this id with a leading `#`. */
  find(selector: string): MiniElement | undefined {
    return this.all((e) =>
      selector.startsWith("#")
        ? e.getAttribute("id") === selector.slice(1)
        : (e.getAttribute("class") ?? "").split(/\s+/).includes(selector),
    )[0];
  }
}

/** A page of its own on `globalThis`: a document, the address, the history, storage, and a wide window. */
export function installMiniDom(hash = "#/"): { body: MiniElement } {
  const body = new MiniElement("body");
  const windowListeners = new Map<string, Set<Listener>>();
  const doc = {
    body,
    // The theme of the shared screens is drawn on the root element (`packages/ui/src/theme.tsx`).
    documentElement: { dataset: {} as Record<string, string> },
    title: "",
    createElement: (name: string) => new MiniElement(name),
    createElementNS: (ns: string, name: string) => new MiniElement(name, ns),
    createTextNode: (data: string) => new MiniText(data),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getElementById: (id: string) => body.find(`#${id}`) ?? null,
  };
  const store = new Map<string, string>();
  const location = { hash };
  const g = globalThis as Record<string, unknown>;
  g.window ??= globalThis;
  g.document = doc;
  g.location = location;
  g.history = {
    scrollRestoration: "auto",
    replaceState: (_s: unknown, _t: string, url: string) => {
      location.hash = url;
    },
    back: () => undefined,
  };
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  g.matchMedia = () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  g.addEventListener = (type: string, l: Listener) => {
    let set = windowListeners.get(type);
    if (set === undefined) {
      set = new Set();
      windowListeners.set(type, set);
    }
    set.add(l);
  };
  g.removeEventListener = (type: string, l: Listener) => windowListeners.get(type)?.delete(l);
  g.getComputedStyle = () => ({ lineHeight: "20px", paddingTop: "0", paddingBottom: "0" });
  g.scrollTo = () => undefined;
  g.scrollY = 0;
  g.innerWidth = 1400;
  g.requestAnimationFrame = (f: () => void) => setTimeout(f, 0);
  g.cancelAnimationFrame = (t: ReturnType<typeof setTimeout>) => clearTimeout(t);
  return { body };
}
