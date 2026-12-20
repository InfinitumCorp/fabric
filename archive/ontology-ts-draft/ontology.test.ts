import { expect } from 'expect';
import { OntologyRegistry } from '../ontology/registry';

describe('OntologyRegistry', () => {
  it('should register an object type', () => {
    const registry = new OntologyRegistry();
    const objType = {
      id: 'ComputeJob',
      name: 'Compute Job',
      version: '1.0.0',
      properties: { name: 'string' },
      metadata: {}
    };
    registry.registerObjectType(objType);
    expect(registry.getObjectType('ComputeJob')).toEqual(objType);
  });
});
