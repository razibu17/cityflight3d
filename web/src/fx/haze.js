import * as THREE from 'three';
import { VIEW_LIMIT } from '../device.js';

/**
 * Aerial-perspective haze: replaces three's FogExp2 with exponential height fog.
 * Haze is densest near the valley floor and thins with altitude (scale height HAZE_H),
 * so distant city blocks fade into the horizon colour while ridges stay readable.
 * scene.fog.density is the extinction per metre at ground level.
 * Every material with fog uses these chunks, including the custom water and fountain shaders.
 */
const HAZE_H = 900.0;

// three.js builds its shaders from named pieces of code ("chunks") stored in
// THREE.ShaderChunk. By replacing the 4 fog chunks BEFORE any material is
// compiled, every material that has fog enabled uses our haze.
THREE.ShaderChunk.fog_pars_vertex = /* glsl */`
#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogView;
#endif`;

THREE.ShaderChunk.fog_vertex = /* glsl */`
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vFogView = mvPosition.xyz;
#endif`;

THREE.ShaderChunk.fog_pars_fragment = /* glsl */`
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying vec3 vFogView;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif`;

THREE.ShaderChunk.fog_fragment = /* glsl */`
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogDist = length(vFogView);
    // direction of the view ray in WORLD space (multiplying by the view matrix
    // from the left = by its transpose = the inverse rotation)
    vec3 fogDir = (vec4(vFogView, 0.0) * viewMatrix).xyz / max(fogDist, 1e-3);
    const float fogB = 1.0 / ${HAZE_H.toFixed(1)};
    float fogDy = fogDir.y * fogDist * fogB;
    // Height fog: density decreases as exp(-height / HAZE_H). Integrating that
    // along the view ray gives this formula (camera height term x average along
    // the ray). Looking upwards -> less haze; looking down a valley -> more.
    float fogH = exp(-max(cameraPosition.y, 0.0) * fogB) * (abs(fogDy) > 1e-4 ? (1.0 - exp(-fogDy)) / fogDy : 1.0);
    // Beer-Lambert law: the fraction of light scattered away grows with distance
    float fogFactor = 1.0 - exp(-fogDensity * fogDist * fogH);
    ${VIEW_LIMIT ? `// limited view (phones, device.js): fully hazed before the end of the drawn area
    fogFactor = max(fogFactor, smoothstep(${(VIEW_LIMIT * 0.35).toFixed(1)}, ${(VIEW_LIMIT * 0.95).toFixed(1)}, fogDist));` : ''}
  #else
    float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
  #endif
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, fogFactor);
#endif`;

export const HAZE_DENSITY = 0.0001;
