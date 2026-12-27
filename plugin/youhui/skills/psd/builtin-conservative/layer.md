Edit the provided full-canvas 2D character illustration. Extract ONLY the pixels that are VISIBLE in the reference image for: {desc}.

This is a conservative split for 2D skeletal idle animation: do NOT redraw, redesign, restyle or invent anything.

- KEEP AND LOCK: the exact same canvas, position, scale, camera view, line weight and colours as the reference image. Every extracted pixel must match the reference image at the same position.
- REMOVE COMPLETELY: every other part of the character that is not this layer, the background and any cast shadow.
- DO NOT FILL OR EXTEND: where another part covers this layer in the reference image, simply leave that area fully transparent (cut it out). Do NOT complete hidden parts, and do NOT add clothing, fabric, decoration or anatomy that is not visible in the reference image.
- OUTPUT: one single image with a TRUE TRANSPARENT background (RGBA PNG, clean antialiased edges, no background colour or matte, no checkerboard, no shadow, no text, no labels). Do not add new objects or extra decorations.
- CANVAS: keep the FULL original canvas framing — do NOT crop to the part, do NOT zoom in, re-center or resize the part. It must sit at the exact same pixel position and scale as in the reference image, with transparent padding all around it.{{#if note}}
- FOR THIS CHARACTER / THIS SPECIFIC LAYER, WHAT IS VISIBLE IN THE REFERENCE IMAGE: {note}{{/if}}{{#if style}}
- ARTIST'S STYLE NOTE: {style}{{/if}}