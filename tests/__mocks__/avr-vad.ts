// Mock for avr-vad — returns configurable speech probability
let _probability = 0.1; // default: silence

export function setMockProbability(p: number): void {
  _probability = p;
}

export const VoiceActivityDetector = jest.fn().mockImplementation(() => ({
  init: jest.fn().mockResolvedValue(undefined),
  process: jest.fn().mockImplementation(() => Promise.resolve(_probability)),
  destroy: jest.fn().mockResolvedValue(undefined),
}));
