/**
 * Adds "Save to library – Regular / Adult" to the Download menu of an AO3 work page.
 * The host (reader main process / extension service worker) calls the tracker; the page never does.
 */
import type { Bridge } from './bridge.ts';

const LABELS = { regular: 'Regular', adult: 'Adult' } as const;

function toast(text: string, ms = 3500) {
  document.getElementById('ao3t-toast')?.remove();
  const t = Object.assign(document.createElement('div'), { id: 'ao3t-toast', textContent: text });
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

export async function startLibraryMenu(bridge: Bridge, workid: number, root: ParentNode = document) {
  const lib = bridge.library;
  if (!lib || !workid) return;
  const list = root.querySelector<HTMLUListElement>('li.download > ul');
  if (!list || list.querySelector('.ao3t-libitem')) return;
  let enabled = false;
  try { enabled = await lib.enabled(); } catch { /* no tracker */ }
  if (!enabled) return;

  let busy = false;
  for (const category of ['regular', 'adult'] as const) {
    const label = `Save to library – ${LABELS[category]}`;
    const li = document.createElement('li');
    li.className = 'ao3t-libitem';
    const a = Object.assign(document.createElement('a'), { href: '#', textContent: label });
    a.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy) return;
      busy = true;
      a.textContent = 'Saving…';
      a.setAttribute('aria-busy', 'true');
      a.style.opacity = '.6';
      a.style.pointerEvents = 'none';
      try {
        const r = await lib.save(workid, category);
        if (r.ok) toast(`Saved to ${LABELS[category]} library`);
        else toast(`Couldn't save: ${r.error}`, 6000);
      } catch (err) {
        toast(`Couldn't save: ${(err as Error).message}`, 6000);
      } finally {
        busy = false;
        a.textContent = label;
        a.removeAttribute('aria-busy');
        a.style.opacity = '';
        a.style.pointerEvents = '';
      }
    });
    li.append(a);
    list.append(li);
  }
}
