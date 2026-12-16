declare module 'imagetracerjs' {
  type Color = { r: number; g: number; b: number; a: number };
  type Segment =
    | { type: 'L'; x1: number; y1: number; x2: number; y2: number }
    | { type: 'Q'; x1: number; y1: number; x2: number; y2: number; x3: number; y3: number };
  type TracePath = { segments: Segment[]; holechildren: number[]; isholepath: boolean; boundingbox: [number, number, number, number] };
  const tracer: {
    imagedataToTracedata(input: { data: Uint8ClampedArray; width: number; height: number }, options: {
      pal: Color[]; colorquantcycles: number; mincolorratio: number; layering: 0;
      ltres: number; qtres: number; pathomit: number; rightangleenhance: boolean;
    }): { layers: TracePath[][]; palette: Color[]; width: number; height: number };
  };
  export default tracer;
}
