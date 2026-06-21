"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { supabase } from "@/lib/supabase";
import type { Question } from "@/types/database";

const DEFAULT_PAGE_SIZE = 10;

// 統一排序規則：按 sortBy 選擇資料庫與 client 端次級排序
function sortQuestions(list: Question[], sortBy: "likes" | "recent") {
  return [...list].sort((a, b) => {
    if (sortBy === "likes") {
      if (b.likes !== a.likes) return b.likes - a.likes;
      return (
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    }
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
}

/**
 * 分頁載入 questions + Realtime 訂閱
 *
 * 策略：
 * - DB 端按 likes DESC, created_at DESC 分頁（高讚的永遠在前面）
 * - 不再 client 端二次排序，由 DB 與 hook 統一維持順序
 * - INSERT / UPDATE 後都重新排序，確保位置正確
 * - 用 idSet 去重避免分頁與 realtime 同時拿到同一筆
 *
 * 已知代價：高讚題目按讚變動時可能在分頁邊界漂移，
 * 教學情境量級不大、可接受。
 */
export function useQuestions(
  pageSize = DEFAULT_PAGE_SIZE,
  sortBy: "likes" | "recent" = "likes"
) {
  const [questions, setQuestions] = useState<Question[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const offsetRef = useRef(0);
  const idSetRef = useRef<Set<string>>(new Set());
  const inFlightRef = useRef(false);
  const lastSortByRef = useRef(sortBy);

  const loadMore = useCallback(async () => {
    if (inFlightRef.current) return;

    if (sortBy !== lastSortByRef.current) {
      lastSortByRef.current = sortBy;
      offsetRef.current = 0;
      idSetRef.current.clear();
      setQuestions([]);
      setHasMore(true);
      setError(null);
    }

    inFlightRef.current = true;

    const isFirst = offsetRef.current === 0;
    if (isFirst) setLoading(true);
    else setLoadingMore(true);

    const from = offsetRef.current;
    const to = from + pageSize - 1;

    const query = supabase.from("questions").select("*");

    if (sortBy === "likes") {
      query.order("likes", { ascending: false }).order("created_at", {
        ascending: false,
      });
    } else {
      query.order("created_at", { ascending: false });
    }

    const { data, error: fetchError } = await query.range(from, to);

    inFlightRef.current = false;

    if (fetchError) {
      setError(fetchError.message);
      setLoading(false);
      setLoadingMore(false);
      return;
    }

    const batch = (data ?? []).filter((q) => {
      if (idSetRef.current.has(q.id)) return false;
      idSetRef.current.add(q.id);
      return true;
    });

    setQuestions((prev) => sortQuestions([...prev, ...batch], sortBy));
    offsetRef.current = from + (data?.length ?? 0);
    setHasMore((data?.length ?? 0) === pageSize);
    setLoading(false);
    setLoadingMore(false);
  }, [pageSize, sortBy]);

  useEffect(() => {
    loadMore();

    const channel = supabase
      .channel("questions-realtime")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "questions" },
        (payload) => {
          const next = payload.new as Question;
          if (idSetRef.current.has(next.id)) return;
          idSetRef.current.add(next.id);
          setQuestions((prev) => sortQuestions([next, ...prev], sortBy));
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "questions" },
        (payload) => {
          const next = payload.new as Question;
          setQuestions((prev) =>
            sortQuestions(
              prev.map((q) => (q.id === next.id ? next : q)),
              sortBy
            )
          );
        }
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "questions" },
        (payload) => {
          const old = payload.old as Pick<Question, "id">;
          idSetRef.current.delete(old.id);
          setQuestions((prev) => prev.filter((q) => q.id !== old.id));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [loadMore, sortBy]);

  return { questions, loading, loadingMore, hasMore, error, loadMore };
}
