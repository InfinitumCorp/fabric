export interface ObjectType {
  id: string;
  name: string;
  version: string;
  properties: Record<string, string>;
  metadata: Record<string, any>;
}

export interface LinkType {
  id: string;
  name: string;
  sourceType: string;
  targetType: string;
  cardinality: '1:1' | '1:N' | 'N:M';
}

export class OntologyRegistry {
  private objectTypes: Map<string, ObjectType> = new Map();
  private linkTypes: Map<string, LinkType> = new Map();

  registerObjectType(type: ObjectType) {
    if (this.objectTypes.has(type.id)) {
      throw new Error(`Object type ${type.id} already exists`);
    }
    this.objectTypes.set(type.id, type);
  }

  registerLinkType(link: LinkType) {
    if (this.linkTypes.has(link.id)) {
      throw new Error(`Link type ${link.id} already exists`);
    }
    this.linkTypes.set(link.id, link);
  }

  getObjectType(id: string): ObjectType | undefined {
    return this.objectTypes.get(id);
  }
}
