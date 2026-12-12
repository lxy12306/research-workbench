import { BufferAttribute, BufferGeometry, Matrix4, MeshPhysicalMaterial, Vector3 } from 'three';
import { BVHShaderGLSL, MeshBVH, MeshBVHUniformStruct } from '/mesh-assets/three-mesh-bvh.js';

const maxVolumeTextureBytes = 128 * 1024 * 1024;
const exitIntersections = BVHShaderGLSL.bvh_ray_functions.replace(
  '&& localDist < minDistance', '&& localSide < 0.0 && localDist > 0.0 && localDist < minDistance',
);
const bvhPrelude = [
  'precision highp isampler2D; precision highp usampler2D;',
  BVHShaderGLSL.bvh_struct_definitions,
  BVHShaderGLSL.common_functions,
  exitIntersections,
  'uniform BVH yanluBvh;',
  'uniform float yanluMetersPerSceneUnit;',
].join('\n');

// Intersect the closed shell in local space, then measure the path in scene units.
// The exit point is projected into Three's opaque-scene transmission buffer.
const volumeFunctions = `
vec4 yanluExitRay(vec3 normal, vec3 toCamera, float ior) {
  vec3 direction = refract(-toCamera, normal, 1.0 / ior);
  if (dot(direction, direction) == 0.0 || determinant(mat3(modelMatrix)) == 0.0) return vec4(0.0);
  mat4 inverseModel = inverse(modelMatrix);
  vec3 point = (inverseModel * vec4(vWorldPosition, 1.0)).xyz;
  vec3 localRay = normalize(mat3(inverseModel) * direction);
  uvec4 hitIndices = uvec4(0u);
  vec3 hitNormal = vec3(0.0);
  vec3 barycentrics = vec3(0.0);
  float side = 0.0;
  float distance = 0.0;
  if (!bvhIntersectFirstHit(yanluBvh, point, localRay,
      hitIndices, hitNormal, barycentrics, side, distance)) return vec4(0.0);
  vec3 exitNormal = normalize(transpose(mat3(inverseModel)) * hitNormal);
  vec3 exitDirection = refract(direction, exitNormal, ior);
  if (dot(exitDirection, exitDirection) == 0.0) return vec4(0.0);
  return vec4(mat3(modelMatrix) * (localRay * distance), 1.0);
}

vec4 yanluTransmittedSample(vec3 ray, float roughness, float ior) {
  vec4 clip = projectionMatrix * viewMatrix * vec4(vWorldPosition + ray, 1.0);
  return getTransmissionSample(clip.xy / clip.w * 0.5 + 0.5, roughness, ior);
}

vec4 yanluTransmittedLight(vec3 n, vec3 v, float roughness, vec3 indices, vec3 attenuation) {
  if (indices.r == indices.g && indices.g == indices.b) {
    vec4 ray = yanluExitRay(n, v, indices.r);
    if (ray.w == 0.0) return vec4(0.0, 0.0, 0.0, 1.0);
    vec4 sampleColor = yanluTransmittedSample(ray.xyz, roughness, indices.r);
    vec3 weight = exp(-attenuation * (yanluMetersPerSceneUnit * length(ray.xyz)));
    return vec4(sampleColor.rgb * weight, 1.0 - (1.0 - sampleColor.a) * (weight.r + weight.g + weight.b) / 3.0);
  }
  vec3 light = vec3(0.0);
  float transparentWeight = 0.0;
  for (int channel = 0; channel < 3; channel++) {
    vec4 ray = yanluExitRay(n, v, indices[channel]);
    if (ray.w == 0.0) continue;
    vec4 sampleColor = yanluTransmittedSample(ray.xyz, roughness, indices[channel]);
    float weight = exp(-attenuation[channel] * (yanluMetersPerSceneUnit * length(ray.xyz)));
    light[channel] = sampleColor[channel] * weight;
    transparentWeight += (1.0 - sampleColor.a) * weight;
  }
  return vec4(light, 1.0 - transparentWeight / 3.0);
}
`;

const transmission = `
material.transmission = transmission * (1.0 - yanluCoverage);
vec3 yanluView = isOrthographic ? transformNormalByInverseViewMatrix(vec3(0.0, 0.0, 1.0), viewMatrix)
  : normalize(cameraPosition - vWorldPosition);
vec3 yanluNormal = transformNormalByInverseViewMatrix(normal, viewMatrix);
vec4 yanluLight = yanluTransmittedLight(yanluNormal, yanluView, material.roughness, yanluIor(), yanluSurface.rgb);
vec3 yanluReflection = EnvironmentBRDF(yanluNormal, yanluView, material.specularColorBlended,
  material.specularF90, material.roughness);
material.transmissionAlpha = mix(1.0, yanluLight.a, material.transmission);
totalDiffuse = mix(totalDiffuse, (1.0 - yanluReflection) * yanluLight.rgb, material.transmission);
`;

const volumeCapacityError = () => new Error('3MF 透射几何超过当前图形设备的预览容量。');

function volumeBounds(parts, textureLimit, remainingBytes) {
  const attributes = parts.map(({ geometry, transform }) => ({
    position: geometry.attributes.position, index: geometry.index, transform,
  }));
  const points = attributes.reduce((count, { position, index }) => count + (index?.count ?? position.count), 0);
  if (!points || Math.ceil(Math.sqrt(points)) > textureLimit || points * 16 > remainingBytes) {
    throw volumeCapacityError();
  }
  const coordinates = new Float32Array(points * 3);
  let offset = 0;
  const point = new Vector3();
  for (const { position, index, transform } of attributes) {
    for (let i = 0; i < (index?.count ?? position.count); i++) {
      const corner = index ? index.getX(i) : i;
      point.fromBufferAttribute(position, corner).applyMatrix4(transform);
      coordinates[offset++] = point.x;
      coordinates[offset++] = point.y;
      coordinates[offset++] = point.z;
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(coordinates, 3));
  const bvh = new MeshBVHUniformStruct();
  try {
    bvh.updateFrom(new MeshBVH(geometry));
    const images = [bvh.index.image, bvh.position.image, bvh.bvhBounds.image, bvh.bvhContents.image];
    const bytes = images.reduce((sum, { data }) => sum + data.byteLength, 0);
    if (bytes > remainingBytes || images.some(({ width, height }) => Math.max(width, height) > textureLimit)) {
      throw volumeCapacityError();
    }
    return { bvh, bytes };
  } catch (error) {
    bvh.dispose();
    throw error;
  } finally {
    geometry.dispose();
  }
}

export function volumeProgram(metersPerSceneUnit, textureLimit) {
  if (!Number.isFinite(Math.fround(metersPerSceneUnit)) || Math.fround(metersPerSceneUnit) <= 0) {
    throw new Error('3MF 透射材质缺少有效的模型单位。');
  }
  const volumes = new Map();
  const instances = new WeakMap();
  let bytes = 0;
  return {
    material(original) {
      return new MeshPhysicalMaterial({
        name: original.name, side: original.side, flatShading: original.flatShading,
        transmission: 1,
      });
    },
    uniforms(mesh) {
      // ThreeMFLoader puts the material meshes of each object under the same parent.
      let siblings = instances.get(mesh.parent);
      if (!siblings) {
        siblings = mesh.parent.children.filter(child => child.isMesh);
        for (const child of siblings) {
          if (child.matrixAutoUpdate) child.updateMatrix();
        }
        instances.set(mesh.parent, siblings);
      }
      const inverse = mesh.matrix.clone().invert();
      const parts = siblings.map(child => ({
        geometry: child.geometry, transform: new Matrix4().multiplyMatrices(inverse, child.matrix),
      }));
      const key = parts.map(({ geometry, transform }) => geometry.uuid + ':' + transform.elements.join(',')).join('/');
      if (!volumes.has(key)) {
        const bounds = volumeBounds(parts, textureLimit, maxVolumeTextureBytes - bytes);
        bytes += bounds.bytes;
        volumes.set(key, bounds);
      }
      return {
        yanluBvh: { value: volumes.get(key).bvh },
        yanluMetersPerSceneUnit: { value: metersPerSceneUnit },
      };
    },
    dispose() {
      for (const { bvh } of volumes.values()) bvh.dispose();
      volumes.clear();
      bytes = 0;
    },
  };
}

export function opticalVolumeShader(fragment) {
  return bvhPrelude + '\n' + fragment
    .replace('#include <transmission_pars_fragment>', '#include <transmission_pars_fragment>\n' + volumeFunctions)
    .replace('#include <transmission_fragment>', transmission)
    .replace('#include <lights_physical_fragment>', [
      '#include <lights_physical_fragment>',
      'vec3 yanluFresnel = (yanluIor() - 1.0) / (yanluIor() + 1.0);',
      'material.specularColor = yanluFresnel * yanluFresnel;',
      'material.specularColorBlended = material.specularColor;',
    ].join('\n'));
}
