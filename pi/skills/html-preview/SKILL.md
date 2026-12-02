---
name: html-preview
description: Use when a pi-console system instruction says HTML previews are rendered and a visual would explain an architecture, flow, UI mockup, layout, or comparison more clearly than prose or ASCII. Skip for simple explanations and for HTML the user needs as code.
---

# HTML preview

Use this format only when the system prompt says pi-console renders HTML previews. Put the visual directly in your assistant response, with the exact `html preview` info string and a closing fence:

````markdown
```html preview
<div>Visual goes here</div>
```
````

Prefer a body fragment. A full HTML document supplies its own styling. Use static HTML and CSS, with inline SVG or `data:` URLs for images. Scripts do not run and external resources, including fonts, do not load. Stay well under 64 KiB. Use a fluid layout that works at widths up to about 800 px and on narrower screens.

For fragments, the viewer supplies the light or dark background and default text color. Let text inherit its color and use `currentColor` for SVG text and strokes. Choose mid-tone accents and fills that work on white and dark gray. If a mockup needs exact colors, give it its own background panel and set the text colors inside it.
