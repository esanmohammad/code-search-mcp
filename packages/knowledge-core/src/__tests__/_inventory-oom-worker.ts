/** Stand-in extraction worker that allocates until its heap cap kills it. */
const hold: number[][] = [];
for (;;) hold.push(new Array(1_000_000).fill(hold.length));
