import { describe, expect, it, vi } from 'vitest';
import {
  TEXT_EMOTION_TOP_K,
  TEXT_EMOTION_DTYPE_VALUES,
  TEXT_EMOTION_WARMUP_TEXT,
  TextEmotionClassifier,
  type TextEmotionClassification,
  type TextEmotionPipeline,
  type TextEmotionPipelineFactory,
} from './text-classifier.js';

const TEST_MODEL = 'SamLowe/roberta-base-go_emotions-onnx';
const TEST_DTYPE = 'fp32';

const { startModel, askModel } = vi.hoisted(() => ({ startModel: vi.fn(), askModel: vi.fn() }));
vi.mock('../../shared/model-thread.js', () => ({
  createModelThread: (options: unknown) => {
    startModel(options);
    return askModel;
  },
}));

function sampleScores(): TextEmotionClassification[] {
  return [
    { label: 'neutral', score: 0.12 },
    { label: 'joy', score: 0.86 },
    { label: 'anger', score: 0.33 },
    { label: 'fear', score: 0.41 },
    { label: 'sadness', score: 0.22 },
    { label: 'surprise', score: 0.18 },
    { label: 'disgust', score: 0.41 },
    { label: 'love', score: 0.29 },
    { label: 'optimism', score: 0.36 },
    { label: 'pessimism', score: 0.13 },
    { label: 'trust', score: 0.25 },
    { label: 'anticipation', score: 0.3 },
    { label: 'confusion', score: 0.17 },
  ];
}

function sorted(scores: TextEmotionClassification[]): TextEmotionClassification[] {
  return [...scores].sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.label.localeCompare(right.label);
  });
}

describe('TextEmotionClassifier', () => {
  it('runs the model on a thread of its own unless another pipeline is given', async () => {
    askModel.mockResolvedValue(sampleScores());
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, cacheDir: '/models' });

    await expect(classifier.classify('what a day')).resolves.toEqual(sorted(sampleScores()));
    expect(startModel).toHaveBeenCalledExactlyOnceWith({
      task: 'text-classification', model: TEST_MODEL, dtype: TEST_DTYPE, cacheDir: '/models',
    });
    expect(askModel).toHaveBeenCalledExactlyOnceWith('what a day', { top_k: TEXT_EMOTION_TOP_K });
  });

  it('lazily loads the model pipeline and returns sorted label scores', async () => {
    const pipeline: TextEmotionPipeline = vi.fn().mockResolvedValue([
      ...sampleScores(),
    ]);
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn().mockResolvedValue(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    expect(pipelineFactory).not.toHaveBeenCalled();

    const result = await classifier.classify('  hello there  ');

    expect(pipelineFactory).toHaveBeenCalledTimes(1);
    expect(pipelineFactory).toHaveBeenCalledWith({
      model: TEST_MODEL,
      cacheDir: undefined,
      dtype: TEST_DTYPE,
    });
    expect(pipeline).toHaveBeenCalledWith('hello there', { top_k: TEXT_EMOTION_TOP_K });

    expect(result).toHaveLength(sampleScores().length);
    expect(result).toEqual(sorted(sampleScores()));
    expect(Object.keys(result[0])).toEqual(['label', 'score']);
    expect(result.filter((entry) => entry.score === 0.41).map((entry) => entry.label))
      .toEqual(['disgust', 'fear']);
  });

  it('reuses one initialized model pipeline across classify calls', async () => {
    const pipeline: TextEmotionPipeline = vi.fn().mockResolvedValue(sampleScores());
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn().mockResolvedValue(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await classifier.classify('first');
    await classifier.classify('second');

    expect(pipelineFactory).toHaveBeenCalledTimes(1);
    expect(pipeline).toHaveBeenCalledTimes(2);
  });

  it('preloads the model with the startup warmup input', async () => {
    const pipeline: TextEmotionPipeline = vi.fn().mockResolvedValue(sampleScores());
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn().mockResolvedValue(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await classifier.preload();

    expect(pipelineFactory).toHaveBeenCalledTimes(1);
    expect(pipeline).toHaveBeenCalledWith(TEXT_EMOTION_WARMUP_TEXT, { top_k: TEXT_EMOTION_TOP_K });
  });

  it('retries lazy initialization after a load failure', async () => {
    const pipeline: TextEmotionPipeline = vi.fn().mockResolvedValue(sampleScores());
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn()
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await expect(classifier.classify('first')).rejects.toThrow('load failed');
    await expect(classifier.classify('second')).resolves.toEqual(sorted(sampleScores()));

    expect(pipelineFactory).toHaveBeenCalledTimes(2);
    expect(pipeline).toHaveBeenCalledTimes(1);
  });

  it('surfaces startup warmup failures with explicit classifier context', async () => {
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn()
      .mockRejectedValue(new Error('load failed'));
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await expect(classifier.preload()).rejects.toThrow(
      'text emotion classifier warmup failed: Error: load failed',
    );
  });

  it('accepts variable label counts from model outputs', async () => {
    const output = [{ label: 'joy', score: 0.9 }];
    const pipeline: TextEmotionPipeline = vi.fn().mockResolvedValue(output);
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn().mockResolvedValue(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await expect(classifier.classify('message')).resolves.toEqual(output);
  });

  it('throws for empty input text', async () => {
    const pipeline: TextEmotionPipeline = vi.fn();
    const pipelineFactory: TextEmotionPipelineFactory = vi.fn().mockResolvedValue(pipeline);
    const classifier = new TextEmotionClassifier({ model: TEST_MODEL, dtype: TEST_DTYPE, pipelineFactory });

    await expect(classifier.classify('   ')).rejects.toThrow('text must be a non-empty string');
    expect(pipelineFactory).not.toHaveBeenCalled();
  });

  it('fails closed when model is missing', () => {
    expect(() => new TextEmotionClassifier({
      model: '   ',
      dtype: TEST_DTYPE,
      pipelineFactory: vi.fn(),
    })).toThrow('text emotion classifier model must be a non-empty string');
  });

  it('fails closed when dtype is missing', () => {
    expect(() => new TextEmotionClassifier({
      model: TEST_MODEL,
      dtype: undefined as unknown as typeof TEXT_EMOTION_DTYPE_VALUES[number],
      pipelineFactory: vi.fn(),
    })).toThrow('text emotion classifier dtype must be a string');
  });

  it('fails closed when dtype is unsupported', () => {
    const unsupportedDtype = 'not-a-dtype';
    expect(TEXT_EMOTION_DTYPE_VALUES).not.toContain(
      unsupportedDtype as unknown as typeof TEXT_EMOTION_DTYPE_VALUES[number],
    );
    expect(() => new TextEmotionClassifier({
      model: TEST_MODEL,
      dtype: unsupportedDtype as unknown as typeof TEXT_EMOTION_DTYPE_VALUES[number],
      pipelineFactory: vi.fn(),
    })).toThrow('unsupported text emotion classifier dtype');
  });
});
