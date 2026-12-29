import { createWindowAPI } from './window-api';

Object.defineProperty(window, 'pandaStage', { value: createWindowAPI(window.pandaStagePort) });
