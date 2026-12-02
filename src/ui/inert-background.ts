interface InertOwner {
    count: number;
    original: boolean;
}

// Fullscreen, dialogs and the mobile drawer can isolate the same element at
// once. Ref-counting owners keeps releasing one from making another's
// background interactive or restoring a stale inert flag.
const owners = new Map<HTMLElement, InertOwner>();

export function acquireInert(element: HTMLElement): () => void {
    let released = false;
    let owner = owners.get(element);
    if (!owner) {
        owner = { count: 0, original: element.inert };
        owners.set(element, owner);
    }
    owner.count++;
    element.inert = true;
    return () => {
        if (released) return;
        released = true;
        const current = owners.get(element);
        if (!current) return;
        if (--current.count === 0) {
            element.inert = current.original;
            owners.delete(element);
        }
    };
}

export function isolateBackground(active: HTMLElement, exclude?: (element: HTMLElement) => boolean): () => void {
    const releases: Array<() => void> = [];
    for (let child: Element = active; child.parentElement; child = child.parentElement) {
        for (const sibling of child.parentElement.children) {
            if (sibling === child || !(sibling instanceof HTMLElement) || exclude?.(sibling)) continue;
            releases.push(acquireInert(sibling));
        }
    }
    return () => {
        for (const release of releases.splice(0)) release();
    };
}
