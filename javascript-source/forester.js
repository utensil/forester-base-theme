import 'ninja-keys';
import 'katex';

import autoRenderMath from 'katex/contrib/auto-render';

function partition(array, isValid) {
 return array.reduce(([pass, fail], elem) => {
  return isValid(elem) ? [[...pass, elem], fail] : [pass, [...fail, elem]];
 }, [[], []]);
}

// KaTeX's default output carries a second, invisible MathML copy of every
// formula. Dropping it removes about a third of the DOM on math-heavy pages.
// Trade-off: that copy is what assistive technology reads, so formulas are no
// longer announced by screen readers (they stay selectable and printable).
// `macros` is shared so `\gdef` definitions still reach later formulas, which
// they would not if auto-render created a fresh macro table per call.
const mathOptions = { output: 'html', macros: {} }

// auto-render's own default ignored regions. Rendering a subtree directly
// bypasses the check it does on the way down, so it has to be repeated here.
const ignoredTags = ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option']

// taken out of document order, a formula that defines macros would run after its
// users, so those are typeset first, in document order
const definesMacros = /\\[gex]?def\b|\\newcommand\b|\\renewcommand\b|\\providecommand\b/

const containsMath = text => /\\[\[(]|\$\$|\\begin\{/.test(text)

function isIgnored(element, root) {
 for (let elt = element; elt && elt !== root; elt = elt.parentElement) {
  if (ignoredTags.includes(elt.nodeName.toLowerCase())) {
   return true
  }
 }
 return false
}

// Return the nearest closed <details> ancestor hiding `element` (exempting the
// <summary> heading of a closed <details>, which remains visible), or null if
// `element` is not hidden by any closed <details>.
function nearestClosedDetails(element, root) {
 if (!element) {
  return null
 }
 if (element.nodeName.toLowerCase() === 'details' && !element.open) {
  return element
 }
 for (let elt = element; elt && elt !== root; elt = elt.parentElement) {
  const parent = elt.parentElement
  if (
   parent &&
   parent.nodeName.toLowerCase() === 'details' &&
   !parent.open &&
   elt.nodeName.toLowerCase() !== 'summary'
  ) {
   return parent
  }
 }
 return null
}

// Collect elements that directly hold a formula without pulling in structural
// containers. In Forester's XSL, display math `\[...\]` can be emitted as a
// bare text node directly inside `<details>` or `<section>`. Handing such a
// container to `autoRenderMath` would recursively typeset the entire chapter
// synchronously and defeat viewport-only deferral. Wrap any direct math text
// run inside an element that has element children (or is a `<details>` /
// `<section>`) in a lightweight `<span>` so every holder is a leaf text run.
function mathHolders(root) {
 const runs = []
 const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
 while (walker.nextNode()) {
  const node = walker.currentNode
  if (node.previousSibling && node.previousSibling.nodeType === Node.TEXT_NODE) {
   continue // the head of this run of text nodes already looked at all of it
  }

  const nodes = [node]
  let text = node.nodeValue || ''
  let sibling = node.nextSibling
  while (sibling && sibling.nodeType === Node.TEXT_NODE) {
   nodes.push(sibling)
   text += sibling.nodeValue || ''
   sibling = sibling.nextSibling
  }

  const parent = node.parentElement
  if (!containsMath(text) || !parent || isIgnored(parent, root)) {
   continue
  }

  runs.push({ parent, nodes })
 }

 const holders = new Set()
 for (const { parent, nodes } of runs) {
  const tag = parent.nodeName.toLowerCase()
  const needsWrapper =
   parent.childElementCount > 0 || tag === 'details' || tag === 'section'
  if (!needsWrapper) {
   holders.add(parent)
   continue
  }
  const span = document.createElement('span')
  parent.insertBefore(span, nodes[0])
  for (const textNode of nodes) {
   span.appendChild(textNode)
  }
  holders.add(span)
 }
 return [...holders]
}

// Render math lazily on demand: only holders currently intersecting the
// viewport margin (and outside closed <details> bodies) are typeset, in
// time-bounded idle slices. Scrolled-past holders are dropped from the queue
// before typesetting so fast scrolling never stalls on off-screen chapters.
function renderMathOnDemand(root, options) {
 const schedule = window.requestIdleCallback
  ? fn => window.requestIdleCallback(fn, { timeout: 1000 })
  : fn => setTimeout(() => fn({ didTimeout: false, timeRemaining: () => 8 }), 16)

 const holders = mathHolders(root)
 const pending = new Set(holders)
 const observed = new Set()
 const intersecting = new Set()
 const blockedByDetails = new Map()
 let next = 0
 let failures = 0
 let scheduled = false
 let finished = false
 let observer = null

 const render = holder => {
  try {
   autoRenderMath(holder, options)
  } catch (e) {
   if (failures++ < 3) {
    console.error('KaTeX rendering failed', e)
   }
  }
 }

 const trackHolder = holder => {
  if (!observer || !pending.has(holder) || observed.has(holder)) {
   return
  }
  const blocker = nearestClosedDetails(holder, root)
  if (blocker) {
   let list = blockedByDetails.get(blocker)
   if (!list) {
    list = []
    blockedByDetails.set(blocker, list)
   }
   list.push(holder)
   return
  }
  observed.add(holder)
  observer.observe(holder)
 }

 const onDetailsToggle = evt => {
  const target = evt.target
  if (!target || target.nodeName.toLowerCase() !== 'details' || !target.open) {
   return
  }
  const blocked = blockedByDetails.get(target)
  if (!blocked) {
   return
  }
  blockedByDetails.delete(target)
  for (const holder of blocked) {
   trackHolder(holder)
  }
 }

 const onBeforePrint = () => {
  for (const holder of [...pending]) {
   if (nearestClosedDetails(holder, root)) {
    continue
   }
   pending.delete(holder)
   intersecting.delete(holder)
   if (observer && observed.delete(holder)) {
    observer.unobserve(holder)
   }
   render(holder)
  }
  if (pending.size === 0) {
   finish()
  }
 }

 const finish = () => {
  finished = true
  if (observer) {
   observer.disconnect()
   observer = null
  }
  observed.clear()
  intersecting.clear()
  blockedByDetails.clear()
  next = holders.length
  root.removeEventListener('toggle', onDetailsToggle, true)
  window.removeEventListener('beforeprint', onBeforePrint)
 }

 // When IntersectionObserver is available, drain only holders currently
 // intersecting the viewport margin; never eagerly typeset off-screen chapters.
 const nextHolder = () => {
  while (intersecting.size > 0) {
   const holder = intersecting.values().next().value
   intersecting.delete(holder)
   if (!pending.has(holder)) {
    continue
   }
   const blocker = nearestClosedDetails(holder, root)
   if (blocker) {
    if (observer && observed.delete(holder)) {
     observer.unobserve(holder)
    }
    trackHolder(holder)
    continue
   }
   pending.delete(holder)
   return holder
  }
  if (observer) {
   return null
  }
  while (next < holders.length) {
   const holder = holders[next++]
   if (pending.delete(holder)) {
    return holder
   }
  }
  return null
 }

 // one idle callback in flight at a time, so an observer delivery and the tail
 // of a slice cannot queue two of them
 const scheduleStep = () => {
  if (scheduled || finished) {
   return
  }
  scheduled = true
  schedule(deadline => {
   scheduled = false
   step(deadline)
  })
 }

 const step = deadline => {
  if (finished) {
   return
  }
  // bound the slice by wall-clock time, not by `didTimeout`: once the timeout
  // fires Chrome reports no remaining idle time, and trusting that flag would
  // let this loop run the whole queue as one long task — the freeze this is
  // here to avoid.
  const startedAt = performance.now()
  const budget = deadline.didTimeout ? 8 : Math.max(4, deadline.timeRemaining())
  while (performance.now() - startedAt < budget) {
   const holder = nextHolder()
   if (!holder) {
    break
   }
   if (observer && observed.delete(holder)) {
    observer.unobserve(holder)
   }
   render(holder)
  }

  if (pending.size === 0 && intersecting.size === 0) {
   finish()
   return
  }
  if (intersecting.size > 0 || !observer) {
   scheduleStep()
  }
 }

 if (pending.size === 0) {
  return
 }

 // A formula that defines macros has to be typeset before any formula that might
 // use one, which taking holders out of document order would otherwise break.
 for (const holder of holders) {
  if (!definesMacros.test(holder.textContent || '')) {
   continue
  }
  pending.delete(holder)
  render(holder)
 }

 if (pending.size === 0) {
  return
 }

 window.addEventListener('beforeprint', onBeforePrint)

 if ('IntersectionObserver' in window) {
  observer = new IntersectionObserver(
   entries => {
    let added = false
    for (const entry of entries) {
     if (!pending.has(entry.target)) {
      continue
     }
     if (entry.isIntersecting) {
      intersecting.add(entry.target)
      added = true
     } else {
      intersecting.delete(entry.target)
     }
    }
    if (added) {
     scheduleStep()
    }
   },
   { rootMargin: '80% 0px 80% 0px' },
  )
  for (const holder of pending) {
   trackHolder(holder)
  }
  root.addEventListener('toggle', onDetailsToggle, true)
 } else {
  scheduleStep()
 }
}

window.addEventListener("load", (event) => {
 renderMathOnDemand(document.body, mathOptions)

 const openAllDetailsAbove = elt => {
  while (elt != null) {
   if (elt.nodeName.toLowerCase() === 'details') {
    elt.open = true
   }

   elt = elt.parentNode;
  }
 }

 const jumpToSubtree = evt => {
  if (evt.target.tagName === "A") {
   return;
  }

  const link = evt.target.closest('span[data-target]')
  const selector = link.getAttribute('data-target')
  const tree = document.querySelector(selector)
  openAllDetailsAbove(tree)
  window.location = selector
 }


 [...document.querySelectorAll("[data-target^='#']")].forEach(
  el => el.addEventListener("click", jumpToSubtree)
 );

 const ninja = document.querySelector('ninja-keys');
 const baseUrl = document.querySelector('html').getAttribute('data-base-url')
 const jsonUrl = `${baseUrl}forest.json`

 fetch(jsonUrl)
  .then((res) => res.json())
  .then((trees) => {
   const items = []
 
   const editIcon = '<svg xmlns="http://www.w3.org/2000/svg" height="20" viewBox="0 -960 960 960" width="20"><path d="M480-120v-71l216-216 71 71-216 216h-71ZM120-330v-60h300v60H120Zm690-49-71-71 29-29q8-8 21-8t21 8l29 29q8 8 8 21t-8 21l-29 29ZM120-495v-60h470v60H120Zm0-165v-60h470v60H120Z"/></svg>'
   const bookmarkIcon = '<svg xmlns="http://www.w3.org/2000/svg" height="20" viewBox="0 -960 960 960" width="20"><path d="M120-40v-700q0-24 18-42t42-18h480q24 0 42.5 18t18.5 42v700L420-167 120-40Zm60-91 240-103 240 103v-609H180v609Zm600 1v-730H233v-60h547q24 0 42 18t18 42v730h-60ZM180-740h480-480Z"/></svg>'
 
   if (window.sourcePath) {
    items.push({
     id: 'edit',
     title: 'Edit current tree in Visual Studio Code',
     section: 'Commands',
     hotkey: 'cmd+e',
     icon: editIcon,
     handler: () => {
      window.location.href = `vscode://file/${window.sourcePath}`
     }
    })
   }
 
   const isTopTree = (item) => {
    return item.tags ? item.tags.includes('top') : false
   }
 
   const addItemToSection = (item, section, icon) => {
    const title =
     item.taxon
      ? (item.title ? `${item.taxon}. ${item.title}` : item.taxon)
      : (item.title ? item.title : "Untitled")
    const fullTitle = `${title} [${item.uri}]`
    items.push({
     id: item.uri,
     title: fullTitle,
     section: section,
     icon: icon,
     handler: () => {
      window.location.href = item.route
     }
    })
   }
 
   const [top, rest] = partition(trees, isTopTree)
   top.forEach((item) => addItemToSection(item, "Top Trees", bookmarkIcon))
   rest.forEach((item) => addItemToSection(item, "All Trees", null))
 
   ninja.data = items
  }); 
});
