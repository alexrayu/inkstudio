import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  CAMERA_CHANGE_EVENT,
  CameraTransformState,
  CanvasNavigationHandle,
} from '../hooks/useCanvasNavigation';
import { useDocumentStore } from '../stores';
import { findPageIndexOfDocument, useProjectStore } from '../stores/useProjectStore';
import { CanvasDimensions } from '../types/editor';
import { getCanvasToViewportMatrix } from '../utils/canvasUtils';
import { mmToPixels } from '../utils/frameEngine';
import {
  guidesForPage,
  numberAlign,
  pageNumberText,
  placeNumber,
  renderNumberImage,
} from '../utils/pageNumbers';

export interface PrintGuidesOverlayProps {
  dimensions: CanvasDimensions;
  livePan: { x: number; y: number };
  liveZoom: number;
  liveRotation: number;
  liveFlipX: boolean;
  liveFlipY: boolean;
  navigation?: CanvasNavigationHandle | null;
}

/**
 * Trim, bleed, inner frame and page number of the open project page, drawn in document space.
 * Follows the camera without React re-renders and is never part of the artwork.
 */
export const PrintGuidesOverlay: React.FC<PrintGuidesOverlayProps> = React.memo(
  ({ dimensions, livePan, liveZoom, liveRotation, liveFlipX, liveFlipY, navigation }) => {
    const pageSpec = useProjectStore((s) => s.project?.page);
    const showPrintGuides = useProjectStore((s) => s.showPrintGuides);
    const pageGuides = pageSpec ? guidesForPage(pageSpec, dimensions) : null;
    const guides = showPrintGuides ? pageGuides : null;
    const project = useProjectStore((s) => s.project);
    const pageIndex = useDocumentStore((s) =>
      findPageIndexOfDocument(
        project,
        s.documents.find((d) => d.id === s.activeDocumentId)
      )
    );
    const numbers = project?.pageNumbers ?? null;
    const numberText = pageNumberText(numbers, pageIndex);
    const numberImage = useMemo(
      () =>
        numbers && numberText !== null
          ? renderNumberImage(numberText, numbers, dimensions.dpi ?? 300)
          : null,
      [numbers, numberText, dimensions.dpi]
    );
    const visible = pageIndex >= 0 && Boolean(guides || numberImage);
    const groupRef = useRef<SVGGElement>(null);
    const dimsRef = useRef(dimensions);
    dimsRef.current = dimensions;

    const applyCamera = useCallback((cam: CameraTransformState) => {
      const m = getCanvasToViewportMatrix(
        cam.pan,
        cam.zoom,
        cam.rotation,
        dimsRef.current,
        1,
        1,
        cam.flipX,
        cam.flipY
      );
      groupRef.current?.setAttribute('transform', `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
    }, []);

    useLayoutEffect(() => {
      if (!visible) return;
      applyCamera(
        navigation
          ? navigation.getCameraState()
          : { pan: livePan, zoom: liveZoom, rotation: liveRotation, flipX: liveFlipX, flipY: liveFlipY }
      );
    });

    useEffect(() => {
      if (!visible) return;
      const unsubscribe = navigation?.subscribeCamera?.(applyCamera);
      const handleCamera = (ev: Event) => {
        const detail = (ev as CustomEvent<CameraTransformState>).detail;
        if (detail) applyCamera(detail);
      };
      window.addEventListener(CAMERA_CHANGE_EVENT, handleCamera);
      return () => {
        unsubscribe?.();
        window.removeEventListener(CAMERA_CHANGE_EVENT, handleCamera);
      };
    }, [visible, navigation, applyCamera]);

    if (!visible || !project) return null;

    const rect = (widthMm: number, heightMm: number) => {
      const dpi = dimensions.dpi ?? 300;
      const width = mmToPixels(widthMm, dpi);
      const height = mmToPixels(heightMm, dpi);
      return {
        x: (dimensions.width - width) / 2,
        y: (dimensions.height - height) / 2,
        width,
        height,
        vectorEffect: 'non-scaling-stroke' as const,
      };
    };

    return (
      <svg
        data-testid="print-guides-overlay"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-[24] w-full h-full overflow-hidden select-none"
      >
        <g ref={groupRef} fill="none" strokeWidth={1}>
          {numbers && numberImage && (
            <image
              href={numberImage.url}
              width={numberImage.width}
              height={numberImage.height}
              {...placeNumber(
                numbers,
                numberAlign(numbers, project.layout, pageIndex),
                dimensions,
                pageGuides,
                numberImage
              )}
            />
          )}
          {guides && guides.bleedMm > 0 && (
            <rect
              {...rect(guides.trimWidthMm + 2 * guides.bleedMm, guides.trimHeightMm + 2 * guides.bleedMm)}
              stroke="rgba(226, 72, 72, 0.9)"
              strokeDasharray="6 4"
            />
          )}
          {guides && (
            <>
              <rect {...rect(guides.trimWidthMm, guides.trimHeightMm)} stroke="rgba(56, 132, 255, 0.95)" />
              <rect {...rect(guides.innerWidthMm, guides.innerHeightMm)} stroke="rgba(38, 166, 118, 0.95)" />
            </>
          )}
        </g>
      </svg>
    );
  }
);

PrintGuidesOverlay.displayName = 'PrintGuidesOverlay';
